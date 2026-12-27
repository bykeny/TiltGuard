using System.Diagnostics;
using System.Text.Json;
using Microsoft.AspNetCore.Diagnostics;

namespace TiltGuard.Infrastructure;

// The uniform error envelope (§3): { "error": { code, message, traceId, details } }.
public static class ApiErrors
{
    // HttpContext.Items key: lets the bearer handler say *why* a request is about to be answered
    // with 401, so an expired token is distinguishable from a missing or forged one.
    public const string AuthFailureCodeKey = "TiltGuard.AuthFailureCode";

    public static object Envelope(string code, string message, HttpContext httpContext, object? details = null) => new
    {
        error = new
        {
            code,
            message,
            traceId = Activity.Current?.Id ?? httpContext.TraceIdentifier,
            details,
        }
    };

    // Gives a body to every error response the framework produces without one: bearer challenges,
    // unknown routes, wrong methods, and bare Results.StatusCode(...) returns.
    public static Task WriteForStatusCodeAsync(HttpContext httpContext)
    {
        var (code, message) = Describe(httpContext.Response.StatusCode);

        if (httpContext.Response.StatusCode == StatusCodes.Status401Unauthorized
            && httpContext.Items[AuthFailureCodeKey] is string authCode)
        {
            (code, message) = (authCode, "The access token has expired.");
        }

        return httpContext.Response.WriteAsJsonAsync(Envelope(code, message, httpContext));
    }

    public static (string Code, string Message) Describe(int statusCode) => statusCode switch
    {
        400 => ("VALIDATION_FAILED", "The request is malformed or has missing or invalid fields."),
        401 => ("UNAUTHORIZED", "Valid credentials are required."),
        403 => ("FORBIDDEN", "You do not have access to this resource."),
        404 => ("NOT_FOUND", "Resource not found."),
        405 => ("METHOD_NOT_ALLOWED", "This method is not supported here."),
        413 => ("PAYLOAD_TOO_LARGE", "The request body is too large."),
        415 => ("UNSUPPORTED_MEDIA_TYPE", "The request body must be application/json."),
        429 => ("RATE_LIMITED", "Too many requests. Please try again later."),
        503 => ("SERVICE_UNAVAILABLE", "The service is temporarily unavailable."),
        >= 500 => ("INTERNAL_ERROR", "Something went wrong. Please try again."),
        _ => ("REQUEST_FAILED", "The request could not be completed."),
    };
}

public sealed class ApiExceptionHandler(ILogger<ApiExceptionHandler> logger) : IExceptionHandler
{
    public async ValueTask<bool> TryHandleAsync(HttpContext httpContext, Exception exception, CancellationToken ct)
    {
        object? details = null;
        int statusCode;

        // Model binding failures: malformed JSON, missing required fields, unparsable query values.
        if (exception is BadHttpRequestException badRequest)
        {
            statusCode = badRequest.StatusCode;
            if (badRequest.InnerException is JsonException { Path: { } path } && path.StartsWith("$.", StringComparison.Ordinal))
                details = new Dictionary<string, string[]> { [path[2..]] = ["Missing or invalid value."] };
        }
        else
        {
            // Handled exceptions are not logged by the middleware, so this is the only record of it.
            statusCode = StatusCodes.Status500InternalServerError;
            logger.LogError(exception, "Unhandled exception for {Method} {Path}.",
                httpContext.Request.Method, httpContext.Request.Path);
        }

        var (code, message) = ApiErrors.Describe(statusCode);
        httpContext.Response.StatusCode = statusCode;
        await httpContext.Response.WriteAsJsonAsync(ApiErrors.Envelope(code, message, httpContext, details), ct);
        return true;
    }
}
