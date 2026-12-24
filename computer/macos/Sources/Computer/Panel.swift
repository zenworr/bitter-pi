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
    private static let wordmark = Bundle.main.url(forResource: "bitter-pi", withExtension: "svg")
        .flatMap { NSImage(contentsOf: $0) }
    private let cream = Color(red: 250/255, green: 249/255, blue: 234/255)
    private let lime = Color(red: 186/255, green: 251/255, blue: 129/255)

    @Environment(\.colorScheme) private var scheme
    @ObservedObject var access: Access
    @State private var duration = 1
    @State private var hours = 1.5

    var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    if let wordmark = Self.wordmark {
                        Image(nsImage: wordmark).resizable().scaledToFit().frame(width: 182, height: 55)
                            .padding(.leading, -15).accessibilityLabel("Bitter Pi")
                    } else {
                        Text("Bitter Pi").font(.title.bold())
                    }
                    Spacer()
                    Toggle("Desktop access", isOn: Binding(get: { access.grant != nil }, set: toggle))
                        .toggleStyle(.switch).labelsHidden().controlSize(.large).tint(lime)
                }
                let state = Text(access.status).foregroundStyle(access.on ? lime : cream)
                Text("\(Text("Desktop access:").fontWeight(.semibold)) \(state)")
                    .font(.system(size: 13)).monospacedDigit()
            }
            .foregroundStyle(cream)
            .padding(.horizontal, 18).padding(.top, 5).padding(.bottom, 13)
            .background(Color(red: 12/255, green: 51/255, blue: 42/255))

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
                let controlAllowed = Permissions.controlAllowed(allowed)
                permission(Permissions.control, controlAllowed, Permissions.requestControl)
                if !controlAllowed {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("In Privacy & Security → \(Permissions.control), turn on Bitter Computer. "
                            + "If it’s missing, use + to add this app:")
                        Text(verbatim: Bundle.main.bundleURL.path(percentEncoded: false))
                            .textSelection(.enabled).foregroundStyle(.secondary)
                        HStack {
                            Link("Open Accessibility Settings…", destination: Permissions.controlSettings)
                            Spacer()
                            Button("Recheck") { access.refresh() }
                        }
                    }
                    .font(.callout)
                }
                if access.grant != nil && allowed.count < Permission.allCases.count {
                    Text("New permissions can take effect immediately. Turn off Desktop access first to keep them private.")
                        .font(.callout).fontWeight(.medium)
                }
                Text("While access is on, any program that can reach the socket, including over a forwarded "
                    + "connection, can see and operate your desktop. macOS may limit which apps it can control. "
                    + "Content sent to a model can leave this Mac and stay in its history.")
                    .font(.system(size: 13)).lineSpacing(3)
                    .foregroundStyle(scheme == .dark ? cream : Color(red: 20/255, green: 57/255, blue: 45/255))
                HStack {
                    Spacer()
                    Button("Quit") { NSApp.terminate(nil) }
                }
            }
            .padding(18)
            .background(scheme == .dark ? Color(red: 18/255, green: 36/255, blue: 30/255)
                        : Color(red: 1, green: 254/255, blue: 248/255))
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
                Button("Allow…") {
                    // A direct shell launch would request permissions for the terminal instead.
                    do {
                        _ = try codeIdentity()
                        request()
                    } catch {
                        NSAlert(error: error).runModal()
                    }
                }
                .accessibilityLabel("Allow \(name)")
            }
        }
    }

    private func toggle(_ wanted: Bool) {
        guard wanted else { return access.stop("Off") }
        let minutes = duration == custom ? min(max(hours, 0.001), 87600) * 60 : durations[duration].minutes
        access.enable(until: minutes.map { Date(timeIntervalSinceNow: $0 * 60) })
    }
}
