import AppKit
import SwiftUI

private let durations: [(label: String, minutes: Double?)] = [
    ("5 minutes", 5), ("15 minutes", 15), ("1 hour", 60), ("4 hours", 240), ("16 hours", 960), ("Indefinitely", nil),
]
private let custom = durations.count

func remaining(until: Date, now: Date = Date()) -> String {
    let seconds = max(0, Int(until.timeIntervalSince(now).rounded(.up)))
    let parts = [(seconds / 3600, "h"), (seconds / 60 % 60, "m")].filter { $0.0 > 0 }.map { "\($0.0)\($0.1)" }
    return parts.isEmpty ? "\(seconds)s" : parts.joined(separator: " ")
}

extension Access {
    var status: String {
        if on { return grant?.until.map { "On · \(remaining(until: $0)) left" } ?? "On until you turn it off" }
        return grant == nil ? "Off" : reason == Access.waiting ? reason : "Paused · \(reason)"
    }

    var detail: String {
        guard let grant else { return reason == "Off" ? "" : reason }
        if on {
            let missing = Permission.allCases.filter { !grant.permissions.contains($0) }
            if missing.isEmpty { return "" }
            let available = Permission.allCases.filter(grant.permissions.contains)
            return "Available: \(available.map(\.use).joined(separator: ", ")). "
                + "Not allowed: \(missing.map(\.use).joined(separator: ", "))."
        }
        return grant.until.map { "\(remaining(until: $0)) left." } ?? "No time limit."
    }
}

struct Panel: View {
    @ObservedObject var access: Access
    @State private var duration = 1
    @State private var hours = 1.5

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                if let icon = NSImage(named: "logo") {
                    Image(nsImage: icon).resizable().frame(width: 48, height: 48).accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text("Desktop access").fontWeight(.semibold)
                    Text(access.status).monospacedDigit()
                        .foregroundStyle(access.on ? Color(red: 0.73, green: 0.98, blue: 0.51) : .white)
                }
                Spacer()
                Toggle("Desktop access", isOn: Binding(get: { access.grant != nil }, set: toggle))
                    .toggleStyle(.switch).labelsHidden()
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 18).padding(.vertical, 12)
            .background(Color(red: 0.05, green: 0.2, blue: 0.16))

            VStack(alignment: .leading, spacing: 12) {
                if !access.detail.isEmpty { Text(access.detail) }
                if access.grant == nil {
                    Picker("Allow access for", selection: $duration) {
                        ForEach(durations.indices, id: \.self) { Text(durations[$0].label).tag($0) }
                        Text("Custom hours").tag(custom)
                    }
                    if duration == custom {
                        TextField("Hours", value: $hours, format: .number)
                    }
                } else if !access.on, access.reason != Access.waiting {
                    Button("Reconnect") { access.open() }
                }
                let allowed = access.panelPermissions
                permission("Screen Recording", allowed.contains(.screen), Permissions.requestScreen)
                permission(Permissions.control, allowed.contains(.input) && allowed.contains(.accessibility),
                           Permissions.requestControl)
                Text("While access is on, any program that can reach the socket, including over a forwarded "
                    + "connection, can see and operate your desktop. macOS may limit which apps it can control. "
                    + "Content sent to a model can leave this Mac and stay in its history.")
                    .font(.callout).foregroundStyle(.secondary)
                HStack {
                    Spacer()
                    Button("Quit") { NSApp.terminate(nil) }
                }
            }
            .padding(18)
        }
        .frame(width: 360)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func permission(_ name: String, _ granted: Bool, _ request: @escaping () -> Void) -> some View {
        HStack {
            Text(name)
            Spacer()
            if granted {
                Text("Allowed").foregroundStyle(.secondary)
            } else {
                Button("Allow…", action: request).accessibilityLabel("Allow \(name)")
            }
        }
    }

    private func toggle(_ wanted: Bool) {
        guard wanted else { return access.stop("Off") }
        let minutes = duration == custom ? min(max(hours, 0.001), 87600) * 60 : durations[duration].minutes
        access.enable(until: minutes.map { Date(timeIntervalSinceNow: $0 * 60) })
    }
}
