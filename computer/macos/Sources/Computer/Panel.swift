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
    @State private var showPath = false
    @State private var contentHeight: CGFloat = 580

    private var waiting: Bool { access.reason == Access.waiting }

    var body: some View {
        // Reserve room for the header and title bar. Only the body scrolls on short displays.
        let available = (NSScreen.main?.visibleFrame.height ?? 900) - 165
        VStack(spacing: 0) {
            header
            ScrollView {
                contents.background {
                    GeometryReader { proxy in
                        Color.clear.onChange(of: proxy.size.height, initial: true) { _, height in
                            contentHeight = height
                        }
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(contentHeight, max(180, available)))
            .background(Palette.body)
        }
        .foregroundStyle(Palette.text)
        .environment(\.colorScheme, .dark)
        .frame(width: 328)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var contents: some View {
        VStack(alignment: .leading, spacing: 14) {
            if access.on {
                Agents(access: access, monitor: access.monitor)
            } else if access.grant == nil {
                VStack(alignment: .leading, spacing: 6) {
                    durationFields
                    if access.detail.isEmpty {
                        Text("When ready, turn on Desktop access above.")
                            .font(.system(size: 12)).foregroundStyle(Palette.muted)
                    } else {
                        Text(access.detail)
                    }
                }
            } else {
                pending
            }
            Palette.divider.frame(height: 1)
            permissions
            Palette.divider.frame(height: 1)
            VStack(alignment: .leading, spacing: 6) {
                heading("Privacy")
                Group {
                    Text("Programs under your account can use these permissions. If you forward access over SSH, programs in the remote account can too.")
                    Text("Pi can send screenshots and app text to your AI provider. "
                        + "They may stay in chat history.")
                }
                .foregroundStyle(Palette.secondary)
            }
            HStack(spacing: 12) {
                if access.grant != nil {
                    Text("Quit disconnects everyone. Access can resume when you reopen the app.")
                        .font(.system(size: 12)).foregroundStyle(Palette.muted)
                }
                Spacer(minLength: 0)
                Button("Quit") { NSApp.terminate(nil) }.fixedSize()
            }
        }
        .font(.system(size: 13)).lineSpacing(2)
        .padding(.horizontal, 18).padding(.top, 14).padding(.bottom, 16)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let wordmark = Self.wordmark {
                Image(nsImage: wordmark).resizable().scaledToFit().frame(width: 182, height: 55)
                    .padding(.leading, -15).accessibilityLabel("Bitter Pi")
            } else {
                Text("Bitter Pi").font(.title.bold()).frame(height: 55)
            }
            HStack {
                // The switch has the same accessible name.
                Text("Desktop access").font(.system(size: 15, weight: .semibold)).accessibilityHidden(true)
                Spacer()
                accessSwitch
            }
            .frame(height: 26).padding(.top, 4)
            Text(access.grant != nil && !access.on && !waiting ? "Paused" : access.status)
                .font(.system(size: 13)).monospacedDigit()
                .foregroundStyle(access.on ? Palette.accent : Palette.text)
                .frame(minHeight: 18)
        }
        .padding(.horizontal, 18).padding(.top, 5).padding(.bottom, 13)
        .background(Palette.header)
    }

    @ViewBuilder private var durationFields: some View {
        field("Allow access for") {
            Picker("Allow access for", selection: $duration) {
                ForEach(durations.indices, id: \.self) { Text(durations[$0].label).tag($0) }
                Text("Custom hours").tag(custom)
            }
            .labelsHidden().fixedSize()
        }
        if duration == custom {
            field("Hours") {
                TextField("Hours", value: $hours, format: .number)
                    .multilineTextAlignment(.trailing).frame(width: 80).accessibilityLabel("Hours")
            }
        }
    }

    /// Access is off here, but the saved grant can still turn it on.
    private var pending: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !waiting { Text(access.reason) }
            Text(access.detail).monospacedDigit()
            Text((waiting ? "Access turns on as soon as you allow a permission below. "
                : "Access can resume automatically with every permission allowed below. ")
                + "To prevent this, turn off Desktop access above.")
            if !waiting { Button("Reconnect") { access.open() } }
        }
    }

    private var permissions: some View {
        let allowed = access.panelPermissions
        let controlAllowed = Permissions.controlAllowed(allowed)
        return VStack(alignment: .leading, spacing: 10) {
            heading("macOS permissions")
            if access.on && allowed.count < Permission.allCases.count {
                Text("Agents can use new permissions immediately. "
                    + "To prevent this, turn off Desktop access above first.")
            }
            permission("Screen Recording", "Lets agents take screenshots of every display.",
                       allowed.contains(.screen), Permissions.requestScreen)
            permission(Permissions.control, "Lets agents click, type, read app text and use app controls.",
                       controlAllowed, Permissions.requestControl)
            if !controlAllowed {
                // One row covers two permissions, so say which one is missing.
                if allowed.contains(.input) || allowed.contains(.accessibility) {
                    if access.on {
                        Text(access.detail)
                    } else if allowed.contains(.input) {
                        Text("macOS already allows mouse and keyboard input.")
                    } else {
                        Text("macOS already allows reading app text and using controls.")
                    }
                }
                Text("In System Settings, turn on Bitter Computer.")
                HStack {
                    Link("Open Accessibility Settings…", destination: Permissions.controlSettings)
                        .foregroundStyle(Palette.accent)
                    Spacer()
                    Button("Recheck") { access.refresh() }
                }
                DisclosureGroup(isExpanded: $showPath) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("In Privacy & Security → \(Permissions.control), "
                            + "click + and add this app, then turn it on:")
                        Text(verbatim: Bundle.main.bundleURL.path(percentEncoded: false)).textSelection(.enabled)
                    }
                    .foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
                } label: {
                    // macOS only makes the arrow clickable.
                    Text("Bitter Computer isn’t listed?").contentShape(Rectangle())
                        .onTapGesture { showPath.toggle() }
                }
            }
        }
    }

    private func heading(_ title: String) -> some View {
        Text(title).font(.system(size: 14, weight: .semibold)).accessibilityAddTraits(.isHeader)
    }

    /// The control supplies the accessible name.
    private func field(_ title: String, @ViewBuilder control: () -> some View) -> some View {
        HStack {
            Text(title).font(.system(size: 14, weight: .semibold)).accessibilityHidden(true)
            Spacer()
            control()
        }
    }

    private func permission(_ name: String, _ use: String, _ granted: Bool,
                            _ request: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline) {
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
                    .fixedSize().accessibilityLabel("Allow \(name)")
                }
            }
            Text(use).foregroundStyle(Palette.secondary)
        }
    }

    private var accessSwitch: some View {
        let grant = Binding(get: { access.grant != nil }, set: toggle)
        let on = grant.wrappedValue
        // Lime means access is on. A waiting or paused grant can still be turned off.
        return Button { grant.wrappedValue.toggle() } label: {
            Circle().fill(access.on ? Palette.header : Color.white)
                .frame(width: 20, height: 20).padding(3)
                .frame(width: 44, height: 26, alignment: on ? .trailing : .leading)
                .background(access.on ? Palette.accent : Palette.off, in: Capsule())
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityRepresentation {
            let toggle = Toggle("Desktop access", isOn: grant).toggleStyle(.switch)
            if on && !access.on {
                toggle.accessibilityValue(waiting ? "Waiting for permission" : "Paused")
            } else {
                toggle
            }
        }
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
                .frame(height: CGFloat(min(rows.count, 3) * 67))
                .scrollIndicators(.visible, axes: .vertical)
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
        let count = usage.calls == 1 ? "1 request" : "\(usage.calls) requests"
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
