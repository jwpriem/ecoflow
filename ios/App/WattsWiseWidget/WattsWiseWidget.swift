import SwiftUI
import WidgetKit

// "Vandaag bespaard" from Home, on the Home Screen and the Lock Screen. The widget fetches GET /api/widget/today
// itself with the session the app hands it (WidgetSession), about every half hour; iOS decides the exact moment.

/// The answer of /api/widget/today (server/api/widget/today.get.ts)
struct TodaySavings: Codable {
    struct Solar: Codable {
        let eur: Double
        let kwh: Double
        let counted: Bool
    }

    let at: Date
    let currency: String
    let total: Double
    let batteries: Double
    let solarHouse: Solar
    let solarFedIn: Solar

    /// The same household at the start of a new day: nothing saved yet, the solar setting kept
    func newDay(_ date: Date) -> TodaySavings {
        TodaySavings(at: date, currency: currency, total: 0, batteries: 0, solarHouse: Solar(eur: 0, kwh: 0, counted: solarHouse.counted), solarFedIn: Solar(eur: 0, kwh: 0, counted: solarFedIn.counted))
    }

    static let sample = TodaySavings(at: Date(), currency: "EUR", total: 1.84, batteries: 1.12, solarHouse: Solar(eur: 0.72, kwh: 3.1, counted: true), solarFedIn: Solar(eur: 0.09, kwh: 1.4, counted: false))
}

enum SavingsState {
    case ok(TodaySavings)
    /// Logged out, or the app hasn't run since the widget came with it
    case signedOut
    /// No answer and nothing from today to fall back on
    case unavailable
}

struct SavingsEntry: TimelineEntry {
    let date: Date
    let state: SavingsState
}

private enum Cache {
    // The widget's own defaults: the last answer, shown while the server can't be reached (only if it is from today)
    private static let key = "lastTodaySavings"

    static func read() -> TodaySavings? {
        guard let data = UserDefaults.standard.data(forKey: key), let s = try? decoder.decode(TodaySavings.self, from: data) else { return nil }
        return Calendar.current.isDateInToday(s.at) ? s : nil
    }

    static func write(_ s: TodaySavings) {
        if let data = try? encoder.encode(s) { UserDefaults.standard.set(data, forKey: key) }
    }

    static func clear() { UserDefaults.standard.removeObject(forKey: key) }
}

private let decoder: JSONDecoder = {
    let d = JSONDecoder()
    d.dateDecodingStrategy = .custom { dec in
        let raw = try dec.singleValueContainer().decode(String.self)
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = f.date(from: raw) ?? ISO8601DateFormatter().date(from: raw) { return date }
        throw DecodingError.dataCorrupted(.init(codingPath: dec.codingPath, debugDescription: "Bad date \(raw)"))
    }
    return d
}()

private let encoder: JSONEncoder = {
    let e = JSONEncoder()
    e.dateEncodingStrategy = .iso8601
    return e
}()

struct SavingsProvider: TimelineProvider {
    func placeholder(in context: Context) -> SavingsEntry {
        SavingsEntry(date: Date(), state: .ok(.sample))
    }

    func getSnapshot(in context: Context, completion: @escaping (SavingsEntry) -> Void) {
        if context.isPreview {
            completion(placeholder(in: context))
            return
        }
        Task { completion(SavingsEntry(date: Date(), state: await Self.fetch())) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SavingsEntry>) -> Void) {
        Task {
            let now = Date()
            let state = await Self.fetch()
            var entries = [SavingsEntry(date: now, state: state)]
            // Half an hour on, or just after midnight when that comes first: a new day starts at € 0
            var next = now.addingTimeInterval(30 * 60)
            if let midnight = Calendar.current.nextDate(after: now, matching: DateComponents(hour: 0, minute: 1), matchingPolicy: .nextTime), midnight < next {
                next = midnight
                if case let .ok(s) = state { entries.append(SavingsEntry(date: midnight, state: .ok(s.newDay(midnight)))) }
            }
            completion(Timeline(entries: entries, policy: .after(next)))
        }
    }

    static func fetch() async -> SavingsState {
        guard let session = WidgetSession.load() else {
            Cache.clear()
            return .signedOut
        }
        var parts = URLComponents(string: session.apiBase)
        parts?.path = "/api/widget/today"
        parts?.queryItems = [URLQueryItem(name: "solar", value: session.solarCount)]
        guard let url = parts?.url else { return .unavailable }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.setValue("Bearer \(session.token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        do {
            let (data, res) = try await URLSession.shared.data(for: req)
            let status = (res as? HTTPURLResponse)?.statusCode ?? 0
            if status == 401 {
                Cache.clear()
                return .signedOut
            }
            guard status == 200 else { return Cache.read().map { .ok($0) } ?? .unavailable }
            let savings = try decoder.decode(TodaySavings.self, from: data)
            Cache.write(savings)
            return .ok(savings)
        } catch {
            return Cache.read().map { .ok($0) } ?? .unavailable
        }
    }
}

// MARK: - Look

/// The app's day and night tokens (app/assets/main.css)
private extension Color {
    static func token(day: UInt32, night: UInt32) -> Color {
        func ui(_ hex: UInt32) -> UIColor { UIColor(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1) }
        return Color(UIColor { $0.userInterfaceStyle == .dark ? ui(night) : ui(day) })
    }

    static let wwBackground = token(day: 0xF6EFE4, night: 0x0B132B)
    static let wwText = token(day: 0x0B132B, night: 0xF4EEE6)
    static let wwMuted = token(day: 0x5E6A80, night: 0x7F8CA3)
    static let wwGood = token(day: 0x17765A, night: 0x5DCAA0)
    static let wwBad = token(day: 0xB3372A, night: 0xF47F6E)
    static let wwBattery = token(day: 0x1D6E8C, night: 0x5BC0DE)
    static let wwSun = token(day: 0x946200, night: 0xF5C451)
}

private let dutch = Locale.current.language.languageCode?.identifier == "nl"

private enum T {
    static let title = dutch ? "Vandaag bespaard" : "Saved today"
    static let short = dutch ? "Bespaard" : "Saved"
    static let batteries = dutch ? "Batterijen" : "Batteries"
    static let solarHouse = dutch ? "Zon in huis" : "Solar in house"
    static let fedIn = dutch ? "Teruglevering" : "Fed in"
    static let signedOut = dutch ? "Open WattsWise om in te loggen" : "Open WattsWise to log in"
    static let unavailable = dutch ? "Nog geen gegevens" : "No data yet"
    static func updated(_ time: String) -> String { dutch ? "Om \(time)" : "At \(time)" }
}

private func eur(_ value: Double, code: String = "EUR") -> String {
    value.formatted(.currency(code: code).precision(.fractionLength(2)))
}

private func time(_ date: Date) -> String {
    date.formatted(date: .omitted, time: .shortened)
}

struct SavingsWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: SavingsEntry

    var body: some View {
        Group {
            switch family {
            case .accessoryInline: inline
            case .accessoryCircular: circular
            case .accessoryRectangular: rectangular
            case .systemMedium: medium
            default: small
            }
        }
        .containerBackground(for: .widget) { Color.wwBackground }
    }

    private var savings: TodaySavings? {
        if case let .ok(s) = entry.state { return s }
        return nil
    }

    private var message: String {
        if case .signedOut = entry.state { return T.signedOut }
        return T.unavailable
    }

    private func amountColor(_ v: Double) -> Color { v < 0 ? .wwBad : .wwGood }

    // Lock Screen

    private var inline: some View {
        Text(savings.map { "\(T.short) \(eur($0.total, code: $0.currency))" } ?? "WattsWise")
    }

    private var circular: some View {
        VStack(spacing: 0) {
            Image(systemName: "bolt.fill").font(.caption2)
            Text(savings.map { eur($0.total, code: $0.currency) } ?? "–")
                .font(.system(.caption, design: .rounded).weight(.semibold))
                .minimumScaleFactor(0.5)
                .lineLimit(1)
        }
    }

    private var rectangular: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(T.title).font(.caption2).widgetAccentable()
            if let s = savings {
                Text(eur(s.total, code: s.currency)).font(.system(.title3, design: .rounded).weight(.semibold))
                Text("\(T.batteries) \(eur(s.batteries, code: s.currency))").font(.caption2).foregroundStyle(.secondary)
            } else {
                Text(message).font(.caption2).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // Home Screen

    private var header: some View {
        HStack(spacing: 4) {
            Image(systemName: "bolt.fill").foregroundStyle(Color.wwBattery)
            Text(T.title).foregroundStyle(Color.wwMuted)
        }
        .font(.caption.weight(.medium))
        .lineLimit(1)
    }

    private func total(_ s: TodaySavings) -> some View {
        Text(eur(s.total, code: s.currency))
            .font(.system(size: 34, weight: .semibold, design: .rounded))
            .foregroundStyle(amountColor(s.total))
            .minimumScaleFactor(0.5)
            .lineLimit(1)
            .contentTransition(.numericText(value: s.total))
    }

    private func updated(_ s: TodaySavings) -> some View {
        Text(T.updated(time(s.at))).font(.caption2).foregroundStyle(Color.wwMuted)
    }

    private var small: some View {
        VStack(alignment: .leading, spacing: 4) {
            header
            Spacer(minLength: 0)
            if let s = savings {
                total(s)
                part(T.batteries, s.batteries, code: s.currency, color: .wwBattery)
                if s.solarHouse.counted || s.solarFedIn.counted {
                    part(dutch ? "Zon" : "Solar", (s.solarHouse.counted ? s.solarHouse.eur : 0) + (s.solarFedIn.counted ? s.solarFedIn.eur : 0), code: s.currency, color: .wwSun)
                }
            } else {
                Text(message).font(.footnote).foregroundStyle(Color.wwText)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    private var medium: some View {
        HStack(alignment: .top, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                header
                Spacer(minLength: 0)
                if let s = savings {
                    total(s)
                    updated(s)
                } else {
                    Text(message).font(.footnote).foregroundStyle(Color.wwText)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            if let s = savings {
                VStack(alignment: .leading, spacing: 6) {
                    Spacer(minLength: 0)
                    part(T.batteries, s.batteries, code: s.currency, color: .wwBattery)
                    if s.solarHouse.eur != 0 || s.solarHouse.counted {
                        part(T.solarHouse, s.solarHouse.eur, code: s.currency, color: .wwSun, counted: s.solarHouse.counted)
                    }
                    if s.solarFedIn.eur != 0 || s.solarFedIn.counted {
                        part(T.fedIn, s.solarFedIn.eur, code: s.currency, color: .wwSun, counted: s.solarFedIn.counted)
                    }
                }
                .frame(maxHeight: .infinity, alignment: .bottom)
            }
        }
    }

    /// One line under the total: a coloured dot, the label and the amount. Solar that doesn't count (the solar
    /// setting) is shown struck through, like "telt niet mee" on Home.
    private func part(_ label: String, _ value: Double, code: String, color: Color, counted: Bool = true) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(label).foregroundStyle(Color.wwMuted)
            Spacer(minLength: 4)
            Text(eur(value, code: code)).foregroundStyle(Color.wwText).strikethrough(!counted).monospacedDigit()
        }
        .font(.caption2)
        .lineLimit(1)
    }
}

@main
struct WattsWiseWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "app.wattswise.savings-today", provider: SavingsProvider()) { entry in
            SavingsWidgetView(entry: entry)
        }
        .configurationDisplayName(T.title)
        .description(dutch ? "Wat je batterijen en zonnepanelen vandaag hebben bespaard." : "What your batteries and solar panels saved today.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular, .accessoryInline, .accessoryCircular])
    }
}

#Preview(as: .systemSmall) {
    WattsWiseWidget()
} timeline: {
    SavingsEntry(date: .now, state: .ok(.sample))
    SavingsEntry(date: .now, state: .signedOut)
}
