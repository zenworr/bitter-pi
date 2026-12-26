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
    var menuStatus: String {
        guard on, let until = grant?.until else { return status }
        let today = Calendar.current.isDateInToday(until)
        return "On until \(until.formatted(date: today ? .omitted : .abbreviated, time: .standard))"
    }

    var status: String {
        if on { return grant?.until.map { "On · \(remaining(until: $0)) left" } ?? "On until you turn it off" }
        return grant == nil ? "Off" : reason == Access.waiting ? reason : "Paused · \(reason)"
    }
}

/// Accessibility and posting events use the same Settings pane, but either can work alone.
/// Only show a separate input row when macOS reports different answers.
struct PermissionRows {
    enum Status { case allowed, request, settings, reopen }
    let screen, accessibility: Status
    let input: Status?

    init(_ granted: Set<Permission>, reopened: Bool, requested: Set<PermissionPane> = []) {
        // macOS may silently ignore a second request. Offer Settings instead.
        func ask(_ pane: PermissionPane) -> Status { requested.contains(pane) ? .settings : .request }
        screen = granted.contains(.screen) ? .allowed : ask(.screen)
        let ax = granted.contains(.accessibility), posting = granted.contains(.input)
        accessibility = ax ? .allowed : ask(.control)
        if posting == ax { input = nil }
        else if posting { input = .allowed }
        else { input = reopened ? ask(.control) : .reopen }
    }

    var complete: Bool { screen == .allowed && accessibility == .allowed && input == nil }

    /// Link to the missing permissions that don't already have a Settings link in the row.
    var helpLinks: [PermissionPane] {
        var links: [PermissionPane] = []
        if screen == .request { links.append(.screen) }
        if accessibility == .request || input == .request || input == .reopen { links.append(.control) }
        return links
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
    @State var reopened: Bool
    let reopen: () -> Void
    @State private var requested: Set<PermissionPane> = []
    @State private var duration = 1
    @State private var hours = 1.5
    @State private var showHelp = false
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
                    if !access.reason.isEmpty && access.reason != "Off" { Text(access.reason) }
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
                    Text("Any program on your account can use this access. If you forward it over SSH, remote programs can too.")
                    Text("Pi can send screenshots and app text to your AI provider and save them in chat.")
                }
                .foregroundStyle(Palette.secondary)
            }
            HStack(spacing: 12) {
                if access.grant != nil {
                    Text("Quit disconnects agents. Reopening can resume access.")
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
            Text(access.grant?.until.map { "\(remaining(until: $0)) left" } ?? "No time limit").monospacedDigit()
            Text(waiting ? "Sharing starts when you allow a permission below. Turn off Desktop access to cancel."
                : "Sharing can resume automatically. Turn off Desktop access to cancel.")
            if !waiting { Button("Reconnect") { access.open() } }
        }
    }

    private var permissions: some View {
        let allowed = access.panelPermissions
        let rows = PermissionRows(allowed, reopened: reopened, requested: requested)
        return VStack(alignment: .leading, spacing: 10) {
            heading("macOS permissions")
            if access.on && !rows.complete {
                Text("Agents can use new permissions immediately.")
            }
            permission(.screen, "Screenshots of all displays", rows.screen)
            permission(.control, rows.input == nil ? "Read app text, use controls, click and type"
                       : "Read app text and use controls", rows.accessibility)
            if let input = rows.input {
                permission(.control, input == .reopen ? "Reopen to recheck clicks and typing" : "Click and type",
                           input, name: "Mouse and keyboard")
            }
            if !rows.complete { help(rows) }
        }
        .onChange(of: allowed) { before, after in
            // A new control grant may need another restart. Screen changes shouldn't cause a loop.
            if before.contains(.accessibility) != after.contains(.accessibility)
                || before.contains(.input) != after.contains(.input) { reopened = false }
            if rows.complete { showHelp = false }
        }
    }

    private var reopenButton: some View {
        Button("Reopen", action: reopen)
            .fixedSize().accessibilityLabel("Reopen Bitter Computer")
    }

    private func help(_ rows: PermissionRows) -> some View {
        let app = Bundle.main.bundleURL
        return DisclosureGroup(isExpanded: $showHelp) {
            VStack(alignment: .leading, spacing: 8) {
                if rows.input != .reopen && !reopened {
                    HStack {
                        Text("Already on in Settings?")
                        Spacer()
                        reopenButton
                    }
                }
                ForEach(rows.helpLinks, id: \.self) { pane in
                    Link("Open \(pane.name) Settings…", destination: pane.url)
                        .foregroundStyle(Palette.accent)
                }
                if rows.accessibility == .allowed && rows.input != nil {
                    Text("macOS checks clicks and typing separately, but uses the same \(Permissions.control) switch.")
                }
                if rows.accessibility != .allowed || rows.screen != .allowed {
                    Text("If Settings lists an older copy, remove only that entry. Drag this app from Finder into the list.")
                    Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([app]) }
                    Text(verbatim: app.path(percentEncoded: false)).textSelection(.enabled).font(.system(size: 12))
                }
            }
            .foregroundStyle(Palette.secondary)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
        } label: {
            // macOS only makes the arrow clickable.
            Text("Permission help").contentShape(Rectangle()).onTapGesture { showHelp.toggle() }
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

    private func permission(_ pane: PermissionPane, _ use: String, _ status: PermissionRows.Status,
                            name: String? = nil) -> some View {
        let name = name ?? pane.name
        return VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline) {
                Text(name)
                Spacer()
                switch status {
                case .allowed:
                    Text("Allowed").foregroundStyle(Palette.secondary)
                case .reopen:
                    reopenButton
                case .settings:
                    Link("Settings…", destination: pane.url).foregroundStyle(Palette.accent)
                        .accessibilityLabel("Open \(pane.name) Settings")
                case .request:
                    Button("Allow…") {
                        // A direct shell launch would request permissions for the terminal instead.
                        do {
                            _ = try codeIdentity()
                            requested.insert(pane)
                            if pane == .screen { Permissions.requestScreen() } else { Permissions.requestControl() }
                        } catch {
                            NSAlert(error: error).runModal()
                        }
                    }
                    .fixedSize().accessibilityLabel("Allow \(name)")
                }
            }
            Text(use).font(.system(size: 12)).foregroundStyle(Palette.secondary)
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
