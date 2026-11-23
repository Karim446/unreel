import SwiftUI
import UIKit

// The tab bar and the feed's top buttons, drawn natively so they get iOS 26's
// Liquid Glass. Instagram's page stays underneath and keeps doing the work:
// filter.js reports what these should show (postChrome) and the buttons call
// back into it (window.__unreel.tab / .header).

/// One tab, as the page reported it.
struct ChromeTab: Identifiable, Equatable {
    let href: String
    let kind: String      // home, reels, messages, search, create, profile
    let selected: Bool
    var id: String { href }
}

/// What the native bars should show right now.
@MainActor
final class ChromeModel: ObservableObject {
    @Published private(set) var tabs: [ChromeTab] = []
    @Published private(set) var showTabs = false
    @Published private(set) var showHeader = false
    @Published private(set) var unread = 0
    @Published private(set) var headerHeight: CGFloat = 44
    @Published private(set) var avatar: UIImage?
    @Published private(set) var logo: UIImage?

    private static let logoKey = "nativeLogoPNG"
    private static let avatarKey = "nativeAvatarImage"
    private static let avatarURLKey = "nativeAvatarURL"
    private var avatarURL = UserDefaults.standard.string(forKey: ChromeModel.avatarURLKey) ?? ""

    /// Tab order, like the current Instagram app.
    private static let order = ["home", "reels", "messages", "search", "create", "profile"]

    /// True once the page has handed over a copy of Instagram's logo.
    static var hasLogo: Bool { UserDefaults.standard.data(forKey: logoKey) != nil }

    init() {
        if let data = UserDefaults.standard.data(forKey: Self.logoKey) {
            logo = UIImage(data: data, scale: 3)
        }
        if let data = UserDefaults.standard.data(forKey: Self.avatarKey) {
            avatar = UIImage(data: data)
        }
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

        if newTabs != tabs { tabs = newTabs }
        let wantTabs = (object["showTabs"] as? Bool) ?? false
        if wantTabs != showTabs { showTabs = wantTabs }
        let wantHeader = (object["showHeader"] as? Bool) ?? false
        if wantHeader != showHeader { showHeader = wantHeader }
        let count = (object["unread"] as? NSNumber)?.intValue ?? 0
        if count != unread { unread = count }
        if let height = (object["headerHeight"] as? NSNumber)?.doubleValue, height >= 30, height <= 120,
           CGFloat(height) != headerHeight {
            headerHeight = CGFloat(height)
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
    /// Instagram's background color, for the soft fade behind the header.
    let pageColor: Color
    let onTab: (String) -> Void
    let onHeader: (String) -> Void
    @Namespace private var selection

    var body: some View {
        VStack(spacing: 0) {
            if chrome.showHeader {
                header.transition(.opacity)
            }
            Spacer(minLength: 0)   // empty: touches here go to the page
            if chrome.showTabs && !chrome.tabs.isEmpty {
                tabBar.transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.smooth(duration: 0.22), value: chrome.showHeader)
        .animation(.smooth(duration: 0.22), value: chrome.showTabs)
    }

    // + on the left, the logo in the middle, the heart on the right, like the app.
    private var header: some View {
        HStack {
            GlassIconButton(systemName: "plus", label: "New post") { onHeader("plus") }
            Spacer()
            GlassIconButton(systemName: "heart", label: "Notifications") { onHeader("heart") }
        }
        .overlay {
            if let logo = chrome.logo {
                Button { onHeader("logo") } label: {
                    Image(uiImage: logo)
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .frame(width: logo.size.width * 1.1, height: logo.size.height * 1.1)
                        .foregroundStyle(.primary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Instagram")
            }
        }
        .padding(.horizontal, 12)
        .frame(height: max(44, chrome.headerHeight))
        .background {
            // Keeps the buttons readable over posts that scroll underneath.
            LinearGradient(stops: [.init(color: pageColor, location: 0),
                                   .init(color: pageColor, location: 0.6),
                                   .init(color: pageColor.opacity(0), location: 1)],
                           startPoint: .top, endPoint: .bottom)
                .padding(.bottom, -16)
                .ignoresSafeArea(edges: .top)
                .allowsHitTesting(false)
        }
    }

    private var tabBar: some View {
        HStack(spacing: 0) {
            ForEach(chrome.tabs) { tab in
                Button {
                    Haptics.play("selection")
                    onTab(tab.href)
                } label: {
                    TabIcon(tab: tab, unread: chrome.unread, avatar: chrome.avatar)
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
        .padding(.horizontal, 18)
        .padding(.bottom, 2)
        .animation(.spring(response: 0.32, dampingFraction: 0.82), value: chrome.tabs)
    }
}

struct GlassIconButton: View {
    let systemName: String
    let label: String
    let action: () -> Void

    var body: some View {
        Button {
            Haptics.play("light")
            action()
        } label: {
            Image(systemName: systemName)
                .font(.system(size: 19, weight: .medium))
                .frame(width: 40, height: 40)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.primary)
        .glassCircle()
        .accessibilityLabel(label)
    }
}

struct TabIcon: View {
    let tab: ChromeTab
    let unread: Int
    let avatar: UIImage?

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
        } else {
            Image(systemName: symbol)
                .font(.system(size: 21, weight: tab.selected ? .semibold : .regular))
                .foregroundStyle(.primary)
        }
    }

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
