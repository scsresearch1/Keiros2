import GoogleMaps
import SwiftUI

@main
struct KeirosTourApp: App {
    init() {
        let key = AppConfig.googleMapsAPIKey
        if !key.isEmpty {
            GMSServices.provideAPIKey(key)
        }
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}
