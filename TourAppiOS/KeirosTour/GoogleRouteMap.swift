import GoogleMaps
import SwiftUI

struct GoogleRouteMap: UIViewRepresentable {
    var path: [CLLocationCoordinate2D]
    var destination: CLLocationCoordinate2D?
    var sessionId: String

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> GMSMapView {
        let camera = GMSCameraPosition(latitude: path.first?.latitude ?? 0, longitude: path.first?.longitude ?? 0, zoom: 15)
        let map = GMSMapView(frame: .zero, camera: camera)
        map.isMyLocationEnabled = true
        map.settings.myLocationButton = true
        map.settings.compassButton = true
        map.mapType = .normal
        return map
    }

    func updateUIView(_ map: GMSMapView, context: Context) {
        guard !path.isEmpty, context.coordinator.sessionId != sessionId else { return }
        map.clear()
        context.coordinator.sessionId = sessionId
        if path.count >= 2 {
            let linePath = GMSMutablePath()
            path.forEach { linePath.add($0) }
            let line = GMSPolyline(path: linePath)
            line.strokeWidth = 6
            line.strokeColor = UIColor(red: 0.17, green: 0.49, blue: 0.91, alpha: 1)
            line.map = map
            let bounds = GMSCoordinateBounds(path: linePath)
            map.animate(with: GMSCameraUpdate.fit(bounds, withPadding: 56))
        } else if let first = path.first {
            map.animate(to: GMSCameraPosition(latitude: first.latitude, longitude: first.longitude, zoom: 16))
        }
        if let destination {
            let marker = GMSMarker(position: destination)
            marker.title = "Destination"
            marker.map = map
        }
    }

    final class Coordinator {
        var sessionId = ""
    }
}
