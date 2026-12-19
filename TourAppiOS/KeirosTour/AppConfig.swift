import Foundation

enum AppConfig {
    static var apiBase: URL {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "KeirosAPIBase") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let url = URL(string: raw), url.scheme == "https" || url.scheme == "http", let host = url.host, !host.isEmpty {
            return url
        }
        return URL(string: "https://keiros-erp-api.onrender.com")!
    }

    static var googleMapsAPIKey: String {
        (Bundle.main.object(forInfoDictionaryKey: "GoogleMapsAPIKey") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }
}
