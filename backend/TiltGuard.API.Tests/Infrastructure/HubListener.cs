using System.Collections.Concurrent;
using Microsoft.AspNetCore.SignalR.Client;
using TiltGuard.Hubs;

namespace TiltGuard.Tests.Infrastructure;

// A connected SignalR client that remembers everything the server pushed, in order.
public sealed class HubListener : IAsyncDisposable
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(15);

    private readonly HubConnection _connection;
    private readonly ConcurrentQueue<object> _received = new();

    private HubListener(HubConnection connection)
    {
        _connection = connection;
        connection.On<TiltAlertPayload>(nameof(ITiltClient.ReceiveTiltAlert), _received.Enqueue);
        connection.On<CooldownLockPayload>(nameof(ITiltClient.CooldownLockEngaged), _received.Enqueue);
        connection.On<CooldownReleasePayload>(nameof(ITiltClient.CooldownLockReleased), _received.Enqueue);
        connection.On<SessionStatePayload>(nameof(ITiltClient.ReceiveSessionState), _received.Enqueue);
    }

    public IReadOnlyList<T> Received<T>() => _received.OfType<T>().ToList();

    public static async Task<HubListener> ConnectAsync(ApiFixture api, TestClient client)
    {
        // The token travels in the query string, as it does from the mobile app's WebSocket.
        var url = new Uri(api.BaseAddress, $"/hubs/tilt?access_token={client.AccessToken}");
        var connection = new HubConnectionBuilder()
            .WithUrl(url, options => options.Headers[ApiFactory.ClientIpHeader] = client.Ip)
            .Build();
        var listener = new HubListener(connection);
        await connection.StartAsync();
        return listener;
    }

    // Returns once the server has replayed the session state. Messages on a connection arrive in
    // order, so anything the server pushed before this call has been received by then.
    public async Task JoinAsync(Guid sessionId)
    {
        var before = Received<SessionStatePayload>().Count;
        await _connection.InvokeAsync(nameof(TiltHub.JoinSession), sessionId);
        await WaitForAsync<SessionStatePayload>(before + 1);
    }

    public Task<CooldownReleasePayload> ConfirmAsync(Guid cooldownId) =>
        _connection.InvokeAsync<CooldownReleasePayload>(nameof(TiltHub.ConfirmCooldownCompliance), cooldownId);

    public async Task<IReadOnlyList<T>> WaitForAsync<T>(int count = 1)
    {
        var deadline = DateTime.UtcNow + Timeout;
        while (Received<T>().Count < count)
        {
            Assert.True(DateTime.UtcNow < deadline,
                $"Timed out waiting for {count} {typeof(T).Name}; got {Received<T>().Count}.");
            await Task.Delay(50);
        }

        return Received<T>();
    }

    public ValueTask DisposeAsync() => _connection.DisposeAsync();
}
