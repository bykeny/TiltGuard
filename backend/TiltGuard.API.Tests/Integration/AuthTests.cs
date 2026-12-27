using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Security.Claims;
using System.Security.Cryptography;
using Microsoft.IdentityModel.Tokens;
using TiltGuard.Tests.Infrastructure;

namespace TiltGuard.Tests.Integration;

[Collection(ApiCollection.Name)]
public sealed class AuthTests(ApiFixture api)
{
    // What the API would have issued 15 minutes ago, or what a forger would.
    private string AccessToken(Guid userId, TimeSpan expiresIn, string? secret = null)
    {
        var expires = DateTime.UtcNow + expiresIn;
        var key = new SymmetricSecurityKey(Convert.FromBase64String(secret ?? api.Factory.JwtSecret));
        return new JwtSecurityTokenHandler().WriteToken(new JwtSecurityToken(
            ApiFactory.Issuer,
            ApiFactory.Audience,
            [new Claim(JwtRegisteredClaimNames.Sub, userId.ToString())],
            notBefore: expires.AddMinutes(-15),
            expires: expires,
            new SigningCredentials(key, SecurityAlgorithms.HmacSha256)));
    }

    private string Expired(TestClient client) => AccessToken(client.UserId, TimeSpan.FromMinutes(-5));

    [Fact]
    public async Task Refresh_rotates_the_pair()
    {
        using var client = await TestClient.RegisterAsync(api);

        var rotated = (await client.RefreshAsync(client.RefreshToken)).Expect(HttpStatusCode.OK);
        var next = rotated.Body.GetProperty("refreshToken").GetString()!;

        Assert.NotEqual(client.RefreshToken, next);
        (await client.RefreshAsync(next, rotated.Body.GetProperty("accessToken").GetString()))
            .Expect(HttpStatusCode.OK);
    }

    [Fact]
    public async Task Refresh_accepts_an_expired_access_token()
    {
        using var client = await TestClient.RegisterAsync(api);

        (await client.RefreshAsync(client.RefreshToken, Expired(client))).Expect(HttpStatusCode.OK);
    }

    [Fact]
    public async Task Reusing_a_spent_refresh_token_revokes_the_session()
    {
        using var client = await TestClient.RegisterAsync(api);
        var rotated = (await client.RefreshAsync(client.RefreshToken)).Expect(HttpStatusCode.OK);
        var current = rotated.Body.GetProperty("refreshToken").GetString()!;

        (await client.RefreshAsync(client.RefreshToken))
            .ExpectError(HttpStatusCode.Unauthorized, "REFRESH_REUSE_DETECTED");

        // The legitimate holder of the newest token is signed out too.
        (await client.RefreshAsync(current)).ExpectError(HttpStatusCode.Unauthorized, "TOKEN_EXPIRED");
    }

    [Fact]
    public async Task Logout_revokes_the_refresh_token()
    {
        using var client = await TestClient.RegisterAsync(api);

        (await client.PostAsync("/api/v1/auth/logout")).Expect(HttpStatusCode.NoContent);

        (await client.RefreshAsync(client.RefreshToken))
            .ExpectError(HttpStatusCode.Unauthorized, "TOKEN_EXPIRED");
    }

    [Fact]
    public async Task Logout_works_with_an_expired_access_token()
    {
        using var client = await TestClient.RegisterAsync(api);
        var expired = Expired(client);
        client.AccessToken = expired;
        (await client.GetAsync("/api/v1/sessions/active"))
            .ExpectError(HttpStatusCode.Unauthorized, "TOKEN_EXPIRED");   // it really is expired

        (await client.PostAsync("/api/v1/auth/logout")).Expect(HttpStatusCode.NoContent);

        (await client.RefreshAsync(client.RefreshToken))
            .ExpectError(HttpStatusCode.Unauthorized, "TOKEN_EXPIRED");
    }

    [Fact]
    public async Task Logout_with_a_forged_token_revokes_nothing()
    {
        using var client = await TestClient.RegisterAsync(api);
        var forged = AccessToken(client.UserId, TimeSpan.FromMinutes(5),
            Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));

        (await client.PostAsync("/api/v1/auth/logout", null, forged))
            .ExpectError(HttpStatusCode.Unauthorized, "UNAUTHORIZED");

        (await client.RefreshAsync(client.RefreshToken)).Expect(HttpStatusCode.OK);
    }
}
