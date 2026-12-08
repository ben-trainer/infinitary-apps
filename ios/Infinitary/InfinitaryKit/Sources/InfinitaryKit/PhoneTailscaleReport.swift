import Darwin
import Foundation

/// What the phone tells the computer it is paired with of its own Tailscale (`phone-tailscale`; docs/ios.md,
/// "Tailscale in this app"), so that computer's Settings → Devices can say whether the phone could reach it from
/// another network: whether Tailscale in this app runs, and whether the phone holds a private-network address of its
/// own, as the Tailscale app gives it.
public struct PhoneTailscaleReading: Equatable, Sendable {
    public var inApp: Bool
    public var privateNetwork: Bool

    public init(inApp: Bool, privateNetwork: Bool) {
        self.inApp = inApp
        self.privateNetwork = privateNetwork
    }

    /// The one argument of `inf:devices:phone-tailscale`.
    public var argument: [String: Any] { ["inApp": inApp, "privateNetwork": privateNetwork] }
}

/// The phone's own private-network address: the shared range the Tailscale app hands out (`100.64.0.0/10`). Tailscale
/// in this app runs in user space and adds no address here, so this reads the Tailscale app alone.
public enum PhonePrivateNetwork {
    /// Whether one of these IPv4 addresses is in `100.64.0.0/10`.
    public static func holds(_ addresses: [String]) -> Bool {
        addresses.contains { address in
            var parsed = in_addr()
            guard inet_pton(AF_INET, address, &parsed) == 1 else { return false }
            let bytes = withUnsafeBytes(of: parsed.s_addr) { Array($0) }
            return bytes[0] == 100 && (bytes[1] & 0xC0) == 64
        }
    }

    /// This phone's own IPv4 addresses on interfaces that are up, loopback aside.
    public static func ownAddresses() -> [String] {
        var first: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&first) == 0, let first else { return [] }
        defer { freeifaddrs(first) }
        var out: [String] = []
        for entry in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let flags = Int32(entry.pointee.ifa_flags)
            guard flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0,
                  let address = entry.pointee.ifa_addr, address.pointee.sa_family == UInt8(AF_INET) else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(address, socklen_t(address.pointee.sa_len), &host, socklen_t(host.count), nil, 0,
                              NI_NUMERICHOST) == 0 else { continue }
            out.append(String(cString: host))
        }
        return out
    }
}

/// Hands the computer the phone's reading once at each welcome and again whenever it reads differently, looking every
/// `lookEvery`: nothing tells an app when the Tailscale app connects, and a Devices map a quarter minute behind is soon
/// enough, as a computer's own look is. A computer that does not list `phone-tailscale` is sent nothing, and its
/// Devices reads the phone unknown.
@MainActor public final class PhoneTailscaleReporter {
    public static let lookEvery: Duration = .seconds(15)
    private var following: Task<Void, Never>?

    public init() {}

    /// Starts again for a new welcome, ending what an earlier one followed. `alive` false ends the following, such as
    /// when the phone shows another computer; a send that fails is tried again at the next look.
    public func reached(takesReport: Bool, every: Duration = lookEvery,
                        alive: @escaping @MainActor () -> Bool,
                        read: @escaping @MainActor () -> PhoneTailscaleReading,
                        send: @escaping @MainActor (PhoneTailscaleReading) async throws -> Void) {
        following?.cancel()
        following = nil
        guard takesReport else { return }
        following = Task { @MainActor in
            var sent: PhoneTailscaleReading?
            while !Task.isCancelled, alive() {
                let now = read()
                if now != sent {
                    do { try await send(now); sent = now } catch {}
                }
                try? await Task.sleep(for: every)
            }
        }
    }

    public func stop() {
        following?.cancel()
        following = nil
    }
}
