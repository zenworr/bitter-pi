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

/// The Browser popup's dark palette. The window doesn't follow the system appearance.
enum Palette {
    static let header = rgb(0x0c332a)
    static let body = rgb(0x12241e)
    static let divider = rgb(0x355047)
    static let text = rgb(0xfaf9ea)
    static let secondary = rgb(0xbed3ca)
    static let muted = rgb(0xafc5bb)
    static let idle = rgb(0x9db5ac)
    static let accent = rgb(0xbafb81)
    static let off = rgb(0x78918a)

    private static func rgb(_ value: Int) -> Color {
        Color(red: Double(value >> 16) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255)
    }
}

struct Panel: View {
    private static let wordmark = Bundle.main.url(forResource: "bitter-pi", withExtension: "svg")
        .flatMap { NSImage(contentsOf: $0) }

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
                    accessSwitch
                }
                let state = Text(access.status).foregroundStyle(access.on ? Palette.accent : Palette.text)
                Text("\(Text("Desktop access:").fontWeight(.semibold)) \(state)")
                    .font(.system(size: 13)).monospacedDigit()
            }
            .padding(.horizontal, 18).padding(.top, 5).padding(.bottom, 13)
            .background(Palette.header)

            VStack(alignment: .leading, spacing: 14) {
                if access.on { Agents(access: access, monitor: access.monitor) }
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
                        Text("In System Settings → Privacy & Security → \(Permissions.control), "
                            + "turn on Bitter Computer. If it’s missing, click + and add this app:")
                        Text(verbatim: Bundle.main.bundleURL.path(percentEncoded: false))
                            .textSelection(.enabled).foregroundStyle(Palette.secondary)
                        HStack {
                            Link("Open Accessibility Settings…", destination: Permissions.controlSettings)
                                .foregroundStyle(Palette.accent)
                            Spacer()
                            Button("Recheck") { access.refresh() }
                        }
                    }
                    .font(.callout)
                }
                if access.grant != nil && allowed.count < Permission.allCases.count {
                    Text("Agents can use new permissions immediately. To prevent this, turn off Desktop access "
                        + "above before granting more.")
                        .font(.callout).fontWeight(.medium)
                }
                Text("While access is on, any program that connects to Bitter Computer, even over SSH, "
                    + "can use the permissions shown here. Screen Recording covers all displays. "
                    + "Accessibility can let agents read text and use app controls. "
                    + "Data sent to a model may leave this computer and stay in chat history.")
                    .font(.system(size: 13)).lineSpacing(3)
                    .foregroundStyle(Palette.secondary)
                HStack {
                    Spacer()
                    Button("Quit") { NSApp.terminate(nil) }
                }
            }
            .padding(.horizontal, 18).padding(.top, 14).padding(.bottom, 16)
            .background(Palette.body)
        }
        .foregroundStyle(Palette.text)
        .environment(\.colorScheme, .dark)
        .frame(width: 328)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func permission(_ name: String, _ granted: Bool, _ request: @escaping () -> Void) -> some View {
        HStack {
            Text(name)
            Spacer()
            if granted {
                Text("Allowed").foregroundStyle(Palette.secondary)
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

    private var accessSwitch: some View {
        let grant = Binding(get: { access.grant != nil }, set: toggle)
        let on = grant.wrappedValue
        return Button { grant.wrappedValue.toggle() } label: {
            Circle().fill(on ? Palette.header : Color.white)
                .frame(width: 20, height: 20).padding(3)
                .frame(width: 44, height: 26, alignment: on ? .trailing : .leading)
                .background(on ? Palette.accent : Palette.off, in: Capsule())
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityRepresentation { Toggle("Desktop access", isOn: grant).toggleStyle(.switch) }
    }

    private func toggle(_ wanted: Bool) {
        guard wanted else { return access.stop("Off") }
        let minutes = duration == custom ? min(max(hours, 0.001), 87600) * 60 : durations[duration].minutes
        access.enable(until: minutes.map { Date(timeIntervalSinceNow: $0 * 60) })
    }
}

private enum AgentFocus: Hashable {
    case heading, disconnect(UUID)
}

private struct Agents: View {
    @FocusState private var focus: AgentFocus?
    /// Each refresh updates the ages.
    @ObservedObject var access: Access
    @ObservedObject var monitor: Monitor

    var body: some View {
        let rows = monitor.rows
        let now = ContinuousClock.now
        VStack(alignment: .leading, spacing: 8) {
            Text(rows.isEmpty ? "No agents connected" : rows.count == 1 ? "1 agent connected"
                : "\(rows.count) agents connected")
                .font(.system(size: 14, weight: .semibold)).accessibilityAddTraits(.isHeader)
                .focusable().focused($focus, equals: .heading)
            if !rows.isEmpty {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(rows) { usage in
                            AgentRow(usage: usage, now: now, focus: $focus) {
                                focus = .heading
                                access.disconnect(usage.id)
                            }
                        }
                    }
                }
                .frame(height: rows.count > 3 ? 168 : CGFloat(rows.count * 67))
                Text("Names aren’t verified. Agents can reconnect.")
                    .font(.system(size: 12)).foregroundStyle(Palette.muted)
            }
        }
    }
}

@MainActor private struct AgentRow: View {
    let usage: Usage
    /// Usage changes in place, so a new time is what redraws the row.
    let now: ContinuousClock.Instant
    @FocusState.Binding var focus: AgentFocus?
    let disconnect: () -> Void

    var body: some View {
        let activity = usage.activity(now: now)
        let identity = usage.project.isEmpty ? usage.name : "\(usage.name) · \(usage.project)"
        let tooltip = Text(verbatim: usage.tooltip)
        let count = usage.calls == 1 ? "1 action" : "\(usage.calls) actions"
        VStack(alignment: .leading, spacing: 0) {
            Palette.divider.frame(height: 1).padding(.bottom, 8)
            HStack(spacing: 8) {
                Circle()
                    .strokeBorder(activity.active ? Palette.accent : Palette.idle, lineWidth: activity.active ? 4 : 1)
                    .frame(width: 8, height: 8).accessibilityHidden(true)
                // Clients choose these labels, so show them verbatim.
                Text(verbatim: identity).font(.system(size: 13, weight: .semibold))
                    .lineLimit(1).truncationMode(.tail).help(tooltip).accessibilityLabel(tooltip)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button(action: disconnect) {
                    Text("Disconnect").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.accent)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain).focused($focus, equals: .disconnect(usage.id)).focusEffectDisabled()
                .overlay {
                    if focus == .disconnect(usage.id) {
                        RoundedRectangle(cornerRadius: 3).stroke(Palette.accent, lineWidth: 2).padding(-3)
                    }
                }
                .fixedSize()
                .accessibilityLabel(Text(verbatim: "Disconnect \(identity)"))
                .accessibilityHint(tooltip)
                .onDisappear {
                    if focus == .disconnect(usage.id) { focus = .heading }
                }
            }
            .frame(height: 17)
            HStack(spacing: 8) {
                Text(verbatim: activity.action).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                Text(verbatim: activity.age).monospacedDigit().foregroundStyle(Palette.muted).fixedSize()
            }
            .font(.system(size: 13)).frame(height: 17).padding(.leading, 16)
            Text(verbatim: usage.host.isEmpty ? count : "\(usage.host) · \(count)")
                .font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.muted)
                .lineLimit(1).truncationMode(.middle).frame(height: 16).padding(.leading, 16)
        }
        .padding(.bottom, 8)
        // Room for the focus ring, which the scroll view would otherwise clip.
        .padding(.trailing, 4)
    }
}
