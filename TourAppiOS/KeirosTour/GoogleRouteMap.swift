import CoreLocation
import SwiftUI
import WebKit

struct GoogleRouteMap: UIViewRepresentable {
    var path: [CLLocationCoordinate2D]
    var destination: CLLocationCoordinate2D?
    var sessionId: String
    var userLatitude: Double?
    var userLongitude: Double?

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let view = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        view.isOpaque = true
        view.backgroundColor = UIColor(red: 0.90, green: 0.93, blue: 0.90, alpha: 1)
        view.overrideUserInterfaceStyle = .light
        view.scrollView.isScrollEnabled = false
        view.scrollView.bounces = false
        view.navigationDelegate = context.coordinator
        context.coordinator.attach(view)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.show(
            path: path,
            destination: destination,
            sessionId: sessionId,
            userLatitude: userLatitude,
            userLongitude: userLongitude
        )
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        private weak var webView: WKWebView?
        private var ready = false
        private var pending: String?
        private var drawnSession = ""

        func attach(_ view: WKWebView) {
            webView = view
            let keyData = (try? JSONSerialization.data(withJSONObject: AppConfig.googleMapsAPIKey, options: .fragmentsAllowed)) ?? Data("\"\"".utf8)
            let keyJSON = String(data: keyData, encoding: .utf8) ?? "\"\""
            view.loadHTMLString(Self.page(keyJSON: keyJSON), baseURL: URL(string: "https://localhost/"))
        }

        func show(
            path: [CLLocationCoordinate2D],
            destination: CLLocationCoordinate2D?,
            sessionId: String,
            userLatitude: Double?,
            userLongitude: Double?
        ) {
            var payload: [String: Any] = [
                "sessionId": sessionId,
                "path": path.map { [$0.latitude, $0.longitude] },
            ]
            if let destination {
                payload["destination"] = [destination.latitude, destination.longitude]
            }
            if let userLatitude, let userLongitude {
                payload["user"] = [userLatitude, userLongitude]
            }
            guard let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8) else { return }
            if ready {
                let redraw = sessionId != drawnSession
                if redraw { drawnSession = sessionId }
                let script = "window.keirosShow && window.keirosShow(\(json), \(redraw ? "true" : "false"));"
                webView?.evaluateJavaScript(script, completionHandler: nil)
            } else {
                pending = "window.keirosShow && window.keirosShow(\(json), true);"
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            if let pending {
                drawnSession = ""
                webView.evaluateJavaScript(pending, completionHandler: nil)
                self.pending = nil
            }
        }

        private static func page(keyJSON: String) -> String {
            """
            <!doctype html>
            <html>
            <head>
            <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
            <style>
              html, body, #map { height: 100%; margin: 0; background: #e5e3df; }
            </style>
            </head>
            <body>
            <div id="map"></div>
            <script>
              const mapsKey = \(keyJSON);
              let map, line, destMarker, userMarker, fitted = '';
              let queued = null;
              function ensureMap(center) {
                if (map || !window.google || !google.maps) return;
                map = new google.maps.Map(document.getElementById('map'), {
                  center: center,
                  zoom: 15,
                  mapTypeId: 'roadmap',
                  disableDefaultUI: true,
                  zoomControl: true,
                  gestureHandling: 'greedy',
                  clickableIcons: false
                });
              }
              window.keirosShow = function(payload, redraw) {
                if (!window.google || !google.maps) {
                  queued = payload;
                  return;
                }
                if (redraw === false && map) {
                  if (payload.user) {
                    const here = { lat: payload.user[0], lng: payload.user[1] };
                    if (!userMarker) {
                      userMarker = new google.maps.Marker({
                        position: here,
                        map: map,
                        icon: {
                          path: google.maps.SymbolPath.CIRCLE,
                          scale: 8,
                          fillColor: '#1a73e8',
                          fillOpacity: 1,
                          strokeColor: '#ffffff',
                          strokeWeight: 3
                        }
                      });
                    } else {
                      userMarker.setPosition(here);
                    }
                  }
                  return;
                }
                const path = (payload.path || []).map(function(pair) {
                  return { lat: pair[0], lng: pair[1] };
                });
                const start = path[0] || { lat: 17.54, lng: 78.57 };
                ensureMap(start);
                if (!map) {
                  queued = payload;
                  return;
                }
                if (line) line.setMap(null);
                if (destMarker) destMarker.setMap(null);
                if (path.length >= 2) {
                  line = new google.maps.Polyline({
                    path: path,
                    map: map,
                    strokeColor: '#1a73e8',
                    strokeOpacity: 1,
                    strokeWeight: 6
                  });
                }
                const dest = payload.destination
                  ? { lat: payload.destination[0], lng: payload.destination[1] }
                  : path[path.length - 1];
                if (dest) {
                  destMarker = new google.maps.Marker({ position: dest, map: map });
                }
                if (payload.sessionId && payload.sessionId !== fitted) {
                  fitted = payload.sessionId;
                  if (path.length >= 2) {
                    const bounds = new google.maps.LatLngBounds();
                    path.forEach(function(point) { bounds.extend(point); });
                    map.fitBounds(bounds, 56);
                  } else {
                    map.setCenter(start);
                    map.setZoom(16);
                  }
                }
                if (payload.user) {
                  const here = { lat: payload.user[0], lng: payload.user[1] };
                  if (!userMarker) {
                    userMarker = new google.maps.Marker({
                      position: here,
                      map: map,
                      icon: {
                        path: google.maps.SymbolPath.CIRCLE,
                        scale: 8,
                        fillColor: '#1a73e8',
                        fillOpacity: 1,
                        strokeColor: '#ffffff',
                        strokeWeight: 3
                      }
                    });
                  } else {
                    userMarker.setPosition(here);
                  }
                }
              };
              const script = document.createElement('script');
              script.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(mapsKey);
              script.onload = function() {
                if (queued) window.keirosShow(queued, true);
              };
              document.head.appendChild(script);
            </script>
            </body>
            </html>
            """
        }
    }
}
