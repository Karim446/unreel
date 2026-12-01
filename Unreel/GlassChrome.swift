import SwiftUI
import UIKit

// The tab bar and the feed's top bar, drawn natively so they get iOS 26's
// Liquid Glass and appear the instant the app opens. Instagram's page stays
// underneath and keeps doing the work: filter.js reports what these should show
// (postChrome), hands over Instagram's own icons as pictures (sendIcons), and the
// buttons call back into it (window.__unreel.tab / .header).

/// One tab, as the page reported it.
struct ChromeTab: Identifiable, Equatable, Codable {
    let href: String
    let kind: String      // home, reels, messages, search, create, profile
    let selected: Bool
    var id: String { href }
}

/// Instagram's icon for a tab, unselected and selected.
struct TabIconPair {
    let off: UIImage
    let on: UIImage
}

/// What the native bars should show right now.
@MainActor
final class ChromeModel: ObservableObject {
    @Published private(set) var tabs: [ChromeTab] = []
    @Published private(set) var showTabs = false
    @Published private(set) var showHeader = false
    @Published private(set) var compact = false
    @Published private(set) var gateUp = false
    @Published private(set) var unread = 0
    @Published private(set) var headerHeight: CGFloat = 44
    @Published private(set) var avatar: UIImage?
    @Published private(set) var logo: UIImage?
    @Published private(set) var icons: [String: TabIconPair] = [:]
    @Published private(set) var plusIcon: UIImage?
    @Published private(set) var heartIcon: UIImage?

    private static let logoKey = "nativeLogoPNG"
    private static let avatarKey = "nativeAvatarImage"
    private static let avatarURLKey = "nativeAvatarURL"
    private static let iconsKey = "nativeIconsJSON"
    private static let tabsKey = "nativeTabs"
    private static let headerHeightKey = "nativeHeaderHeight"
    private var avatarURL = UserDefaults.standard.string(forKey: ChromeModel.avatarURLKey) ?? ""

    /// Tab order, like the current Instagram app.
    private static let order = ["home", "reels", "messages", "search", "create", "profile"]

    /// True once the page has handed over a copy of Instagram's logo.
    static var hasLogo: Bool { UserDefaults.standard.data(forKey: logoKey) != nil }

    /// The bars as they should be drawn (nothing over the limits screen).
    var tabsVisible: Bool { showTabs && !gateUp && !tabs.isEmpty }
    var headerVisible: Bool { showHeader && !gateUp }

    init() {
        let defaults = UserDefaults.standard
        if let data = defaults.data(forKey: Self.logoKey) {
            logo = UIImage(data: data, scale: 3)
        }
        if let data = defaults.data(forKey: Self.avatarKey) {
            avatar = UIImage(data: data)
        }
        if let json = defaults.string(forKey: Self.iconsKey) {
            applyIcons(json: json)
        }
        if let data = defaults.data(forKey: Self.tabsKey),
           let saved = try? JSONDecoder().decode([ChromeTab].self, from: data) {
            tabs = saved
        }
        let height = defaults.double(forKey: Self.headerHeightKey)
        if height >= 30 && height <= 120 { headerHeight = CGFloat(height) }
    }

    /// Before a page loads: show the bars it will have, from what's known, so
    /// they're there from the first frame instead of popping in afterwards.
    func prime(for url: URL) {
        // Foundation drops the trailing slash ("/direct/inbox/" -> "/direct/inbox").
        let path = url.absoluteURL.path.isEmpty ? "/" : url.absoluteURL.path
        let trimmed = { (text: String) in text.count > 1 && text.hasSuffix("/") ? String(text.dropLast()) : text }
        // Which tab this page belongs to, if any (pages like a chat have no bar).
        var selectedKind: String?
        if path == "/" {
            selectedKind = "home"
        } else if path.hasPrefix("/direct/inbox") || path == "/direct" {
            selectedKind = "messages"
        } else if path.hasPrefix("/explore") {
            selectedKind = "search"
        } else if let profile = tabs.first(where: { $0.kind == "profile" }), trimmed(path) == trimmed(profile.href) {
            selectedKind = "profile"
        }
        compact = false
        showHeader = path == "/"
        showTabs = selectedKind != nil && !tabs.isEmpty
        if let selectedKind {
            tabs = tabs.map { ChromeTab(href: $0.href, kind: $0.kind, selected: $0.kind == selectedKind) }
        }
    }

    /// The limits screen went up or down (from limits.js, before anything else).
    func setGate(_ up: Bool) {
        if up != gateUp { gateUp = up }
    }

    /// Tapping the shrunken tab bar opens it up again.
    func expand() {
        if compact { compact = false }
    }

    /// A state message from filter.js.
    func update(json: String) {
        guard let data = json.data(using: .utf8),
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }

        let reported = (object["tabs"] as? [[String: Any]]) ?? []
        var seen = Set<String>()
        let newTabs = reported.compactMap { item -> ChromeTab? in
            guard let href = item["href"] as? String, let kind = item["kind"] as? String,
                  Self.order.contains(kind), seen.insert(href).inserted else { return nil }
            return ChromeTab(href: href, kind: kind, selected: (item["selected"] as? Bool) ?? false)
        }
        .sorted { (Self.order.firstIndex(of: $0.kind) ?? 99) < (Self.order.firstIndex(of: $1.kind) ?? 99) }

        if !newTabs.isEmpty && newTabs != tabs {
            tabs = newTabs
            if let saved = try? JSONEncoder().encode(newTabs) {
                UserDefaults.standard.set(saved, forKey: Self.tabsKey)
            }
        }
        let wantTabs = (object["showTabs"] as? Bool) ?? false
        if wantTabs != showTabs { showTabs = wantTabs }
        let wantHeader = (object["showHeader"] as? Bool) ?? false
        if wantHeader != showHeader { showHeader = wantHeader }
        let wantCompact = (object["compact"] as? Bool) ?? false
        if wantCompact != compact { compact = wantCompact }
        let count = (object["unread"] as? NSNumber)?.intValue ?? 0
        if count != unread { unread = count }
        if let height = (object["headerHeight"] as? NSNumber)?.doubleValue, height >= 30, height <= 120,
           CGFloat(height) != headerHeight {
            headerHeight = CGFloat(height)
            UserDefaults.standard.set(height, forKey: Self.headerHeightKey)
        }
        if let url = object["avatar"] as? String, !url.isEmpty, url != avatarURL {
            avatarURL = url
            loadAvatar(url)
        }
    }

    /// The profile photo for the Profile tab, kept for the next launch.
    private func loadAvatar(_ address: String) {
        guard let url = URL(string: address), url.scheme == "https" else { return }
        Task { [weak self] in
            guard let result = try? await URLSession.shared.data(from: url) else { return }
            let data = result.0
            guard data.count < 500_000, let image = UIImage(data: data) else { return }
            guard let self, self.avatarURL == address else { return }   // a newer photo arrived meanwhile
            self.avatar = image
            UserDefaults.standard.set(data, forKey: ChromeModel.avatarKey)
            UserDefaults.standard.set(address, forKey: ChromeModel.avatarURLKey)
        }
    }

    /// Instagram's icons as pictures (from filter.js's sendIcons), kept for later launches.
    func storeIcons(json: String) {
        guard json.utf8.count < 2_000_000, applyIcons(json: json) else { return }
        UserDefaults.standard.set(json, forKey: Self.iconsKey)
    }

    @discardableResult
    private func applyIcons(json: String) -> Bool {
        guard let data = json.data(using: .utf8),
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let tabIcons = object["icons"] as? [String: Any] else { return false }
        var pairs: [String: TabIconPair] = [:]
        for (kind, value) in tabIcons {
            guard Self.order.contains(kind), let entry = value as? [String: Any],
                  let off = Self.picture(entry["off"]) else { continue }
            pairs[kind] = TabIconPair(off: off, on: Self.picture(entry["on"]) ?? off)
        }
        guard !pairs.isEmpty else { return false }
        icons = pairs
        let header = object["header"] as? [String: Any]
        plusIcon = Self.picture(header?["plus"]) ?? plusIcon
        heartIcon = Self.picture(header?["heart"]) ?? heartIcon
        return true
    }

    /// A "data:image/png;base64,..." picture drawn at 3x.
    private static func picture(_ value: Any?) -> UIImage? {
        guard let text = value as? String, text.hasPrefix("data:image/png;base64,"),
              let comma = text.firstIndex(of: ","),
              let bytes = Data(base64Encoded: String(text[text.index(after: comma)...])),
              bytes.count < 200_000 else { return nil }
        return UIImage(data: bytes, scale: 3)
    }

    /// Instagram's logo as a picture (from filter.js's sendLogo), kept for later launches.
    func storeLogo(json: String) {
        guard let data = json.data(using: .utf8),
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let png = object["png"] as? String,
              let comma = png.firstIndex(of: ","), png.hasPrefix("data:image/png;base64"),
              let bytes = Data(base64Encoded: String(png[png.index(after: comma)...])),
              bytes.count < 400_000,
              let image = UIImage(data: bytes, scale: 3),
              image.size.width >= 40, image.size.height >= 10 else { return }
        UserDefaults.standard.set(bytes, forKey: Self.logoKey)
        logo = image
    }
}

// MARK: - Glass, with a plain blur on iOS versions before 26

extension View {
    @ViewBuilder func glassCapsule() -> some View {
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular.interactive(), in: .capsule)
        } else {
            self.background(.ultraThinMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
        }
    }

    @ViewBuilder func glassCircle() -> some View {
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular.interactive(), in: .circle)
        } else {
            self.background(.ultraThinMaterial, in: Circle())
                .overlay(Circle().strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
        }
    }
}

// MARK: - The bars

struct GlassChrome: View {
    @ObservedObject var chrome: ChromeModel
    /// Instagram's background color: the top bar is solid, like the app's.
    let pageColor: Color
    let onTab: (String) -> Void
    let onHeader: (String) -> Void
    @Namespace private var selection

    var body: some View {
        VStack(spacing: 0) {
            if chrome.headerVisible {
                header
            }
            Spacer(minLength: 0)   // empty: touches here go to the page
            if chrome.tabsVisible {
                tabBar.transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.15), value: chrome.tabsVisible)
    }

    // + on the left, the logo in the middle, the heart on the right, like the app.
    // Solid and the same height as Instagram's own bar, which sits hidden underneath.
    private var header: some View {
        HStack(spacing: 0) {
            HeaderButton(image: chrome.plusIcon, fallback: "plus.app", label: "New post") { onHeader("plus") }
            Spacer(minLength: 0)
            HeaderButton(image: chrome.heartIcon, fallback: "heart", label: "Notifications") { onHeader("heart") }
        }
        .overlay {
            Button { onHeader("logo") } label: {
                if let logo = chrome.logo {
                    Image(uiImage: logo)
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .frame(width: logo.size.width * 1.1, height: logo.size.height * 1.1)
                } else {
                    Text("Instagram").font(.system(size: 22, weight: .semibold))
                }
            }
            .buttonStyle(.plain)
            .foregroundStyle(.primary)
            .accessibilityLabel("Instagram")
        }
        .padding(.horizontal, 6)
        .frame(height: chrome.headerHeight)
        .frame(maxWidth: .infinity)
        .background(pageColor.ignoresSafeArea(edges: .top))
    }

    private var tabBar: some View {
        HStack(spacing: 0) {
            if chrome.compact, let tab = chrome.tabs.first(where: { $0.selected }) ?? chrome.tabs.first {
                // Scrolling down: the bar shrinks to the current tab, like the app.
                Button {
                    Haptics.play("light")
                    chrome.expand()
                } label: {
                    TabIcon(tab: tab, unread: chrome.unread, avatar: chrome.avatar, icons: chrome.icons)
                        .frame(width: 56, height: 56)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .glassCircle()
                .transition(.scale(scale: 0.6, anchor: .leading).combined(with: .opacity))
                Spacer(minLength: 0)
            } else {
                HStack(spacing: 0) {
                    ForEach(chrome.tabs) { tab in
                        Button {
                            Haptics.play("selection")
                            onTab(tab.href)
                        } label: {
                            TabIcon(tab: tab, unread: chrome.unread, avatar: chrome.avatar, icons: chrome.icons)
                                .frame(maxWidth: .infinity)
                                .frame(height: 54)
                                .background {
                                    if tab.selected {
                                        Capsule()
                                            .fill(Color.primary.opacity(0.1))
                                            .matchedGeometryEffect(id: "selected", in: selection)
                                    }
                                }
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(tab.kind.capitalized)
                        .accessibilityAddTraits(tab.selected ? AccessibilityTraits.isSelected : AccessibilityTraits())
                    }
                }
                .padding(4)
                .glassCapsule()
                .transition(.scale(scale: 0.6, anchor: .leading).combined(with: .opacity))
            }
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 2)
        .animation(.spring(response: 0.35, dampingFraction: 0.86), value: chrome.compact)
        .animation(.spring(response: 0.3, dampingFraction: 0.85), value: chrome.tabs)
    }
}

/// A plain icon in the top bar (Instagram's own picture when the page has sent it).
struct HeaderButton: View {
    let image: UIImage?
    let fallback: String
    let label: String
    let action: () -> Void

    var body: some View {
        Button {
            Haptics.play("light")
            action()
        } label: {
            Group {
                if let image {
                    Image(uiImage: image).renderingMode(.template).resizable().scaledToFit()
                } else {
                    Image(systemName: fallback).resizable().scaledToFit()
                }
            }
            .frame(width: 24, height: 24)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.primary)
        .accessibilityLabel(label)
    }
}

struct TabIcon: View {
    let tab: ChromeTab
    let unread: Int
    let avatar: UIImage?
    let icons: [String: TabIconPair]

    var body: some View {
        ZStack(alignment: .topTrailing) {
            icon
            if tab.kind == "messages" && unread > 0 {
                Text(unread > 99 ? "99+" : "\(unread)")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 5)
                    .frame(minWidth: 18, minHeight: 18)
                    .background(Capsule().fill(Color(red: 1, green: 0.19, blue: 0.25)))
                    .offset(x: 11, y: -7)
            }
        }
    }

    @ViewBuilder private var icon: some View {
        if tab.kind == "profile" {
            Group {
                if let avatar {
                    Image(uiImage: avatar).resizable().scaledToFill()
                } else {
                    Image(systemName: "person.crop.circle.fill").resizable().scaledToFit()
                        .foregroundStyle(.secondary)
                }
            }
            .frame(width: 26, height: 26)
            .clipShape(Circle())
            .overlay {
                if tab.selected {
                    Circle().stroke(Color.primary, lineWidth: 1.5).padding(-3)
                }
            }
        } else if let pair = icons[tab.kind] {
            // Instagram's own icon.
            Image(uiImage: tab.selected ? pair.on : pair.off)
                .renderingMode(.template)
                .resizable()
                .scaledToFit()
                .frame(width: 24, height: 24)
                .foregroundStyle(.primary)
        } else {
            Image(systemName: symbol)
                .font(.system(size: 21, weight: tab.selected ? .semibold : .regular))
                .foregroundStyle(.primary)
        }
    }

    /// Stand-ins until the page has sent Instagram's icons (first launch only).
    private var symbol: String {
        switch tab.kind {
        case "home": return tab.selected ? "house.fill" : "house"
        case "reels": return tab.selected ? "play.rectangle.fill" : "play.rectangle"
        case "messages": return tab.selected ? "paperplane.fill" : "paperplane"
        case "search": return "magnifyingglass"
        case "create": return "plus.app"
        default: return "circle"
        }
    }
}
