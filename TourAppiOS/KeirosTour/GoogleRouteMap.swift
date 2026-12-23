import CoreLocation
import SwiftUI
import WebKit

struct GoogleRouteMap: UIViewRepresentable {
    var path: [CLLocationCoordinate2D]
    var insidePath: [CLLocationCoordinate2D] = []
    var start: CLLocationCoordinate2D?
    var destination: CLLocationCoordinate2D?
    var sessionId: String
    var userLatitude: Double?
    var userLongitude: Double?
    var userHeading: Double = -1
    var userAccuracy: Double = 15
    var userSpeed: Double = -1
    var previewing = false
    var previewIndex = 0
    var previewLatitude: Double?
    var previewLongitude: Double?
    var previewNextLatitude: Double?
    var previewNextLongitude: Double?
    var travelMode = "walk"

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
            insidePath: insidePath,
            start: start,
            destination: destination,
            sessionId: sessionId,
            userLatitude: userLatitude,
            userLongitude: userLongitude,
            userHeading: userHeading,
            userAccuracy: userAccuracy,
            userSpeed: userSpeed,
            previewing: previewing,
            previewIndex: previewIndex,
            previewLatitude: previewLatitude,
            previewLongitude: previewLongitude,
            previewNextLatitude: previewNextLatitude,
            previewNextLongitude: previewNextLongitude,
            travelMode: travelMode
        )
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        private weak var webView: WKWebView?
        private var ready = false
        private var pending: String?
        private var drawnSession = ""
        private var drawnSignature = ""

        func attach(_ view: WKWebView) {
            webView = view
            let keyData = (try? JSONSerialization.data(withJSONObject: AppConfig.googleMapsAPIKey, options: .fragmentsAllowed)) ?? Data("\"\"".utf8)
            let keyJSON = String(data: keyData, encoding: .utf8) ?? "\"\""
            view.loadHTMLString(Self.page(keyJSON: keyJSON), baseURL: URL(string: "https://localhost/"))
        }

        func show(
            path: [CLLocationCoordinate2D],
            insidePath: [CLLocationCoordinate2D],
            start: CLLocationCoordinate2D?,
            destination: CLLocationCoordinate2D?,
            sessionId: String,
            userLatitude: Double?,
            userLongitude: Double?,
            userHeading: Double,
            userAccuracy: Double,
            userSpeed: Double,
            previewing: Bool,
            previewIndex: Int,
            previewLatitude: Double?,
            previewLongitude: Double?,
            previewNextLatitude: Double?,
            previewNextLongitude: Double?,
            travelMode: String
        ) {
            var payload: [String: Any] = [
                "sessionId": sessionId,
                "path": path.map { [$0.latitude, $0.longitude] },
                "insidePath": insidePath.map { [$0.latitude, $0.longitude] },
            ]
            if let start {
                payload["start"] = [start.latitude, start.longitude]
            }
            if let destination {
                payload["destination"] = [destination.latitude, destination.longitude]
            }
            if let userLatitude, let userLongitude {
                payload["user"] = [userLatitude, userLongitude]
                payload["heading"] = userHeading
                payload["accuracy"] = userAccuracy
                payload["speed"] = userSpeed
            }
            payload["previewing"] = previewing
            payload["previewIndex"] = previewIndex
            payload["previewKey"] = previewing ? "\(sessionId):\(previewIndex)" : ""
            payload["travelMode"] = travelMode
            let signature = [
                sessionId,
                travelMode,
                String(path.count),
                path.first.map { "\($0.latitude),\($0.longitude)" } ?? "",
                path.last.map { "\($0.latitude),\($0.longitude)" } ?? "",
                String(insidePath.count),
            ].joined(separator: "|")
            if previewing, let previewLatitude, let previewLongitude, Self.isPlaced(previewLatitude, previewLongitude) {
                payload["preview"] = [previewLatitude, previewLongitude]
            }
            if previewing, let previewNextLatitude, let previewNextLongitude, Self.isPlaced(previewNextLatitude, previewNextLongitude) {
                payload["previewNext"] = [previewNextLatitude, previewNextLongitude]
            }
            guard let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8) else { return }
            if ready {
                let redraw = signature != drawnSignature
                if redraw {
                    drawnSession = sessionId
                    drawnSignature = signature
                }
                let script = "window.keirosShow && window.keirosShow(\(json), \(redraw ? "true" : "false"));"
                webView?.evaluateJavaScript(script, completionHandler: nil)
            } else {
                pending = "window.keirosShow && window.keirosShow(\(json), true);"
            }
        }

        private static func isPlaced(_ latitude: Double, _ longitude: Double) -> Bool {
            abs(latitude) <= 90 && abs(longitude) <= 180 && !(latitude == 0 && longitude == 0)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            if let pending {
                drawnSession = ""
                drawnSignature = ""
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
              .gm-style .gm-style-mtc { margin-top: env(safe-area-inset-top); }
            </style>
            </head>
            <body>
            <div id="map"></div>
            <script>
              const mapsKey = \(keyJSON);
              const MAP_TYPE_STORAGE = 'keiros_map_type_id';
              let map, line, insideLine, startMarker, destMarker, userMarker, accuracyCircle, fitted = '';
              let queued = null;
              let smoothPos = null;
              let lastUser = null;
              let routePath = [];
              let previewLine = null;
              let previewMarker = null;
              let previewKey = '';
              let previewingNow = false;
              function readStoredMapTypeId() {
                try {
                  const value = localStorage.getItem(MAP_TYPE_STORAGE);
                  if (value === 'roadmap' || value === 'hybrid' || value === 'satellite' || value === 'terrain') return value;
                } catch (e) {}
                return 'hybrid';
              }
              function writeStoredMapTypeId(id) {
                try {
                  if (id === 'roadmap' || id === 'hybrid' || id === 'satellite' || id === 'terrain') {
                    localStorage.setItem(MAP_TYPE_STORAGE, id);
                  }
                } catch (e) {}
              }
              function pinIcon(fill, label) {
                const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="44" viewBox="0 0 36 44">'
                  + '<path d="M18 1c-8.3 0-15 6.7-15 15 0 11.2 15 27 15 27s15-15.8 15-27C33 7.7 26.3 1 18 1z" fill="' + fill + '" stroke="#fff" stroke-width="2"/>'
                  + '<circle cx="18" cy="16" r="7" fill="#fff"/>'
                  + '<text x="18" y="20" text-anchor="middle" font-size="11" font-family="Arial,sans-serif" font-weight="700" fill="' + fill + '">' + label + '</text>'
                  + '</svg>';
                return {
                  url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg),
                  scaledSize: new google.maps.Size(36, 44),
                  anchor: new google.maps.Point(18, 44)
                };
              }
              function livePuckIcon(heading) {
                const hasHeading = typeof heading === 'number' && heading >= 0;
                const rot = hasHeading ? heading : 0;
                const arrow = hasHeading
                  ? '<path d="M40 4 L55 30 L40 24 L25 30 Z" fill="#1a73e8" stroke="#ffffff" stroke-width="3" stroke-linejoin="round"/>'
                  : '';
                const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80">'
                  + '<g transform="rotate(' + rot.toFixed(1) + ' 40 40)">'
                  + arrow
                  + '<circle cx="40" cy="40" r="16" fill="#1a73e8" stroke="#ffffff" stroke-width="5"/>'
                  + '<circle cx="40" cy="40" r="5.5" fill="#ffffff"/>'
                  + '</g></svg>';
                return {
                  url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg),
                  scaledSize: new google.maps.Size(56, 56),
                  anchor: new google.maps.Point(28, 28)
                };
              }
              function metersBetween(a, b) {
                const dLat = (b.lat - a.lat) * 111320;
                const dLng = (b.lng - a.lng) * 111320 * Math.cos(a.lat * Math.PI / 180);
                return Math.hypot(dLat, dLng);
              }
              function snapToRoute(here, accuracy) {
                if (!routePath || routePath.length < 2) return { pos: here, onRoute: false, heading: null };
                let best = null;
                for (let i = 1; i < routePath.length; i++) {
                  const a = routePath[i - 1];
                  const b = routePath[i];
                  const ax = 0;
                  const ay = 0;
                  const bx = (b.lng - a.lng) * 111320 * Math.cos(a.lat * Math.PI / 180);
                  const by = (b.lat - a.lat) * 111320;
                  const px = (here.lng - a.lng) * 111320 * Math.cos(a.lat * Math.PI / 180);
                  const py = (here.lat - a.lat) * 111320;
                  const ab2 = bx * bx + by * by;
                  let t = ab2 > 0 ? ((px - ax) * bx + (py - ay) * by) / ab2 : 0;
                  t = Math.max(0, Math.min(1, t));
                  const lat = a.lat + (b.lat - a.lat) * t;
                  const lng = a.lng + (b.lng - a.lng) * t;
                  const dist = metersBetween(here, { lat: lat, lng: lng });
                  if (!best || dist < best.dist) {
                    const heading = (Math.atan2(bx, by) * 180 / Math.PI + 360) % 360;
                    best = { dist: dist, lat: lat, lng: lng, heading: heading };
                  }
                }
                const gate = Math.max(28, (accuracy || 15) * 1.1);
                if (!best || best.dist >= gate) return { pos: here, onRoute: false, heading: null };
                const t = Math.min(0.35, Math.max(0.08, (accuracy || 15) / 80));
                return {
                  pos: {
                    lat: best.lat * (1 - t) + here.lat * t,
                    lng: best.lng * (1 - t) + here.lng * t
                  },
                  onRoute: true,
                  heading: best.heading
                };
              }
              function blendPosition(prev, next, speed, accuracy) {
                if (!prev) return next;
                const meters = metersBetween(prev, next);
                const acc = Math.max(8, accuracy || 20);
                const spd = typeof speed === 'number' && speed >= 0 ? speed : 0;
                const stationary = spd < 0.6;
                if (stationary && meters < Math.max(4, acc * 0.45)) return prev;
                const alpha = stationary ? 0.12 : spd < 4 ? 0.22 : spd < 12 ? 0.38 : 0.55;
                const boost = meters > Math.max(25, acc * 1.2) ? Math.min(0.85, alpha + 0.35) : alpha;
                return {
                  lat: prev.lat + (next.lat - prev.lat) * boost,
                  lng: prev.lng + (next.lng - prev.lng) * boost
                };
              }
              function nearestIndex(path, point) {
                if (!path || !path.length || !point) return 0;
                let best = 0;
                let bestDist = Infinity;
                for (let i = 0; i < path.length; i++) {
                  const dist = metersBetween(path[i], point);
                  if (dist < bestDist) {
                    bestDist = dist;
                    best = i;
                  }
                }
                return best;
              }
              function clearPreviewMarks() {
                if (previewLine) {
                  previewLine.setMap(null);
                  previewLine = null;
                }
                if (previewMarker) {
                  previewMarker.setMap(null);
                  previewMarker = null;
                }
              }
              function fitRouteOverview(payload) {
                if (!map) return;
                const path = (payload.path || []).map(function(pair) {
                  return { lat: pair[0], lng: pair[1] };
                });
                const insidePath = (payload.insidePath || []).map(function(pair) {
                  return { lat: pair[0], lng: pair[1] };
                });
                if (path.length >= 2 || insidePath.length >= 2) {
                  const bounds = new google.maps.LatLngBounds();
                  path.forEach(function(point) { bounds.extend(point); });
                  insidePath.forEach(function(point) { bounds.extend(point); });
                  if (payload.start) bounds.extend({ lat: payload.start[0], lng: payload.start[1] });
                  if (payload.destination) bounds.extend({ lat: payload.destination[0], lng: payload.destination[1] });
                  map.fitBounds(bounds, 56);
                }
              }
              function applyPreview(payload) {
                if (!map) return;
                if (!payload.previewing) {
                  clearPreviewMarks();
                  if (previewingNow) {
                    previewingNow = false;
                    previewKey = '';
                    fitRouteOverview(payload);
                  }
                  return;
                }
                if (!payload.preview) return;
                previewingNow = true;
                const here = { lat: payload.preview[0], lng: payload.preview[1] };
                const next = payload.previewNext
                  ? { lat: payload.previewNext[0], lng: payload.previewNext[1] }
                  : null;
                const path = routePath.length ? routePath : [];
                const startIndex = nearestIndex(path, here);
                const endIndex = next ? nearestIndex(path, next) : Math.min(path.length - 1, startIndex + 1);
                const from = Math.min(startIndex, endIndex);
                const to = Math.max(startIndex, endIndex);
                const slice = path.slice(from, to + 1);
                if (slice.length >= 2) {
                  if (!previewLine) {
                    previewLine = new google.maps.Polyline({
                      path: slice,
                      map: map,
                      strokeColor: '#ffffff',
                      strokeOpacity: 0.95,
                      strokeWeight: 8,
                      zIndex: 20
                    });
                  } else {
                    previewLine.setPath(slice);
                    previewLine.setMap(map);
                  }
                } else if (previewLine) {
                  previewLine.setMap(null);
                  previewLine = null;
                }
                if (!previewMarker) {
                  previewMarker = new google.maps.Marker({
                    position: here,
                    map: map,
                    zIndex: 60,
                    optimized: false,
                    icon: {
                      path: google.maps.SymbolPath.CIRCLE,
                      scale: 8,
                      fillColor: '#ffffff',
                      fillOpacity: 1,
                      strokeColor: '#1a73e8',
                      strokeWeight: 3
                    }
                  });
                } else {
                  previewMarker.setPosition(here);
                  previewMarker.setMap(map);
                }
                if (payload.previewKey && payload.previewKey === previewKey) return;
                previewKey = payload.previewKey || '';
                const bounds = new google.maps.LatLngBounds();
                bounds.extend(here);
                path.forEach(function(point) {
                  if (metersBetween(point, here) <= 140) bounds.extend(point);
                });
                if (next && metersBetween(here, next) <= 180) bounds.extend(next);
                map.fitBounds(bounds, { top: 72, right: 36, bottom: 260, left: 36 });
                google.maps.event.addListenerOnce(map, 'idle', function() {
                  const zoom = map.getZoom() || 17;
                  if (zoom > 18) map.setZoom(18);
                  if (zoom < 16) map.setZoom(16);
                });
              }
              function placeUser(payload) {
                if (!map || !payload.user) return;
                const here = { lat: payload.user[0], lng: payload.user[1] };
                const accuracy = typeof payload.accuracy === 'number' ? payload.accuracy : 15;
                const speed = typeof payload.speed === 'number' ? payload.speed : -1;
                const snapped = snapToRoute(here, accuracy);
                let heading = typeof payload.heading === 'number' ? payload.heading : -1;
                let moveHeading = null;
                if (lastUser && speed >= 0.6) {
                  const moved = metersBetween(lastUser, here);
                  if (moved > 1.5) {
                    moveHeading = (Math.atan2(
                      (here.lng - lastUser.lng) * Math.cos(here.lat * Math.PI / 180),
                      here.lat - lastUser.lat
                    ) * 180 / Math.PI + 360) % 360;
                  }
                }
                if (moveHeading != null) {
                  heading = moveHeading;
                  if (snapped.onRoute && snapped.heading != null) {
                    const vsRoute = Math.abs(((moveHeading - snapped.heading + 540) % 360) - 180);
                    if (vsRoute < 85) heading = snapped.heading;
                  }
                } else if (snapped.onRoute && snapped.heading != null) {
                  heading = snapped.heading;
                }
                lastUser = here;
                const smoothed = blendPosition(smoothPos, snapped.pos, snapped.onRoute ? Math.max(speed, 2) : speed, snapped.onRoute ? Math.min(accuracy, 10) : accuracy);
                smoothPos = smoothed;
                const icon = livePuckIcon(heading);
                if (!userMarker) {
                  userMarker = new google.maps.Marker({
                    position: smoothed,
                    map: map,
                    icon: icon,
                    zIndex: 1000,
                    optimized: false,
                    title: 'You'
                  });
                } else {
                  userMarker.setPosition(smoothed);
                  userMarker.setIcon(icon);
                }
                const radius = Math.max(8, Math.min(35, accuracy || 15));
                if (!accuracyCircle) {
                  accuracyCircle = new google.maps.Circle({
                    map: map,
                    center: smoothed,
                    radius: radius,
                    strokeColor: '#1a73e8',
                    strokeOpacity: 0.45,
                    strokeWeight: 1,
                    fillColor: '#1a73e8',
                    fillOpacity: 0.1,
                    zIndex: 5
                  });
                } else {
                  accuracyCircle.setCenter(smoothed);
                  accuracyCircle.setRadius(radius);
                }
              }
              function ensureMap(center) {
                if (map || !window.google || !google.maps) return;
                const initialType = readStoredMapTypeId();
                map = new google.maps.Map(document.getElementById('map'), {
                  center: center,
                  zoom: 15,
                  mapTypeId: initialType,
                  disableDefaultUI: true,
                  mapTypeControl: true,
                  mapTypeControlOptions: {
                    style: google.maps.MapTypeControlStyle.HORIZONTAL_BAR,
                    position: google.maps.ControlPosition.TOP_LEFT,
                    mapTypeIds: ['roadmap', 'hybrid', 'satellite']
                  },
                  zoomControl: true,
                  gestureHandling: 'greedy',
                  clickableIcons: false
                });
                map.addListener('maptypeid_changed', function() {
                  writeStoredMapTypeId(String(map.getMapTypeId() || ''));
                });
              }
              window.keirosShow = function(payload, redraw) {
                if (!window.google || !google.maps) {
                  queued = payload;
                  return;
                }
                if (redraw === false && map) {
                  placeUser(payload);
                  applyPreview(payload);
                  return;
                }
                previewKey = '';
                const path = (payload.path || []).map(function(pair) {
                  return { lat: pair[0], lng: pair[1] };
                });
                const mapCenter = path[0] || { lat: 17.54, lng: 78.57 };
                ensureMap(mapCenter);
                if (!map) {
                  queued = payload;
                  return;
                }
                if (line) line.setMap(null);
                if (insideLine) insideLine.setMap(null);
                if (startMarker) startMarker.setMap(null);
                if (destMarker) destMarker.setMap(null);
                if (path.length >= 2) {
                  if (payload.travelMode === 'walk') {
                    line = new google.maps.Polyline({
                      path: path,
                      map: map,
                      strokeOpacity: 0,
                      strokeWeight: 0,
                      icons: [{
                        icon: {
                          path: google.maps.SymbolPath.CIRCLE,
                          fillColor: '#ea4335',
                          fillOpacity: 1,
                          strokeColor: '#ffffff',
                          strokeWeight: 1.5,
                          strokeOpacity: 1,
                          scale: 5
                        },
                        offset: '0',
                        repeat: '14px'
                      }]
                    });
                  } else {
                    line = new google.maps.Polyline({
                      path: path,
                      map: map,
                      strokeColor: '#1a73e8',
                      strokeOpacity: 1,
                      strokeWeight: 6
                    });
                  }
                }
                const insidePath = (payload.insidePath || []).map(function(pair) {
                  return { lat: pair[0], lng: pair[1] };
                });
                if (insidePath.length >= 2) {
                  insideLine = new google.maps.Polyline({
                    path: insidePath,
                    map: map,
                    strokeColor: '#14b8a6',
                    strokeOpacity: 1,
                    strokeWeight: 6
                  });
                }
                routePath = insidePath.length >= 2 ? path.concat(insidePath) : path;
                const start = payload.start
                  ? { lat: payload.start[0], lng: payload.start[1] }
                  : (path[0] || null);
                const dest = payload.destination
                  ? { lat: payload.destination[0], lng: payload.destination[1] }
                  : path[path.length - 1];
                if (start) {
                  startMarker = new google.maps.Marker({
                    position: start,
                    map: map,
                    title: 'Start',
                    zIndex: 40,
                    optimized: false,
                    icon: pinIcon('#0ea5e9', 'S')
                  });
                }
                if (dest) {
                  destMarker = new google.maps.Marker({
                    position: dest,
                    map: map,
                    title: 'Destination',
                    zIndex: 45,
                    optimized: false,
                    icon: pinIcon('#ea4335', 'D')
                  });
                }
                if (payload.sessionId && payload.sessionId !== fitted) {
                  fitted = payload.sessionId;
                  if (path.length >= 2 || insidePath.length >= 2) {
                    const bounds = new google.maps.LatLngBounds();
                    path.forEach(function(point) { bounds.extend(point); });
                    insidePath.forEach(function(point) { bounds.extend(point); });
                    if (start) bounds.extend(start);
                    if (dest) bounds.extend(dest);
                    map.fitBounds(bounds, 56);
                  } else {
                    map.setCenter(start);
                    map.setZoom(16);
                  }
                }
                placeUser(payload);
                applyPreview(payload);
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
