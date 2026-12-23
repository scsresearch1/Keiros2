import CoreLocation
import Foundation

enum ApiError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        if case .message(let text) = self { return text }
        return nil
    }
}

enum JSONValue {
    static func object(from data: Data) throws -> [String: Any] {
        let parsed = try JSONSerialization.jsonObject(with: data)
        guard let object = parsed as? [String: Any] else {
            throw ApiError.message("The server sent an unexpected response.")
        }
        return object
    }

    static func string(_ value: Any?) -> String {
        if let text = value as? String { return text }
        if let number = value as? NSNumber { return number.stringValue }
        return ""
    }

    static func double(_ value: Any?) -> Double? {
        if let number = value as? NSNumber { return number.doubleValue }
        if let text = value as? String { return Double(text) }
        return nil
    }
}

struct PropertyHit: Identifiable, Equatable, Codable {
    var propertyId: String
    var name: String
    var address: String
    var city: String
    var code: String
    var distanceM: Int?

    var id: String { propertyId }

    var placeLine: String {
        let street = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let town = city.trimmingCharacters(in: .whitespacesAndNewlines)
        if street.isEmpty { return town.isEmpty ? "Mapped property" : town }
        if town.isEmpty || street.localizedCaseInsensitiveContains(town) { return street }
        return "\(street), \(town)"
    }
}

struct PlaceChoice: Identifiable, Equatable {
    var id: String
    var name: String
    var detail: String
    var latitude: Double = 0
    var longitude: Double = 0
    var kind: String = ""
    var floorLabel: String = ""
    var buildingName: String = ""
    var details: String = ""
    var photoUrl: String = ""
    var floorPlanUrl: String = ""
    var amenities: String = ""
    var instructions: String = ""
    var accessible: Bool = false
    var available: Bool = true
}

struct FloorMap: Identifiable, Equatable {
    var id: String
    var label: String
    var buildingName: String
    var floorPlanUrl: String
    var points: [PlaceChoice]
}

struct GuidedStop: Identifiable, Equatable {
    var id: String
    var name: String
    var floorLabel: String
    var buildingName: String
    var status: String
    var dwellSec: Int
}

struct GuidedTour: Equatable {
    var id: String
    var status: String
    var stops: [GuidedStop]
    var completed: Int
    var pending: Int
    var skipped: Int
}

struct IndoorLeg {
    var steps: [NavStep]
    var floors: [FloorMap]
    var place: PlaceChoice?
    var askConfirm: Bool
    var sessionId: String
    var propertyNote: String
}

struct NavStep: Identifiable, Equatable {
    var id: String
    var phase: String
    var instruction: String
    var latitude: Double
    var longitude: Double
    var distanceM: Double
    var stopId: String
    var floorLabel: String
    var floorId: String = ""
    var stopName: String = ""
    var indoorKind: String = ""
    var maneuver: String = ""
    var title: String = ""
}

struct CampusPoint: Equatable {
    var name: String
    var latitude: Double
    var longitude: Double
}

struct NavPlan: Equatable {
    var sessionId: String
    var distanceMiles: Double
    var durationMinutes: Double
    var traffic: String
    var weather: String
    var temperatureF: Double?
    var path: [CLLocationCoordinate2D]
    var insidePath: [CLLocationCoordinate2D]
    var campusPoints: [CampusPoint]
    var steps: [NavStep]
    var entrance: CLLocationCoordinate2D?
    var origin: CLLocationCoordinate2D
    var destinationName: String
    var destination: CLLocationCoordinate2D

    static func == (lhs: NavPlan, rhs: NavPlan) -> Bool { lhs.sessionId == rhs.sessionId }
}

enum KeirosClient {
    static func search(_ query: String) async throws -> [PropertyHit] {
        var parts = URLComponents(url: AppConfig.apiBase.appendingPathComponent("api/v1/properties/search"), resolvingAgainstBaseURL: false)!
        parts.queryItems = [URLQueryItem(name: "q", value: query)]
        let object = try await send(url: parts.url!, method: "GET", body: nil, token: nil)
        return (object["results"] as? [[String: Any]] ?? []).compactMap(propertyHit)
    }

    static func nearby(latitude: Double, longitude: Double) async throws -> PropertyHit? {
        let object = try await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/properties/nearby"),
            method: "POST",
            body: ["latitude": latitude, "longitude": longitude],
            token: nil
        )
        guard let match = object["match"] as? [String: Any] else { return nil }
        return propertyHit(match)
    }

    static func saveVisitor(id: String, name: String, phone: String) async throws {
        _ = try await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/visitors"),
            method: "POST",
            body: ["id": id, "name": name, "phone": phone],
            token: nil
        )
    }

    static func open(code: String, propertyId: String) async throws -> (token: String, property: PropertyHit) {
        var body: [String: Any] = [:]
        if !code.isEmpty { body["code"] = code }
        if !propertyId.isEmpty { body["propertyId"] = propertyId }
        let object = try await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/access/open"),
            method: "POST",
            body: body,
            token: nil
        )
        let token = JSONValue.string(object["apiKey"])
        guard !token.isEmpty, let property = (object["property"] as? [String: Any]).flatMap(propertyHit) else {
            throw ApiError.message("This property could not be opened.")
        }
        return (token, property)
    }

    static func hierarchy(token: String) async throws -> (buildings: [PlaceChoice], floors: [PlaceChoice], units: [PlaceChoice]) {
        let object = try await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/hierarchy"),
            method: "GET",
            body: nil,
            token: token
        )
        let buildings = (object["buildings"] as? [[String: Any]] ?? []).map { row in
            PlaceChoice(id: JSONValue.string(row["id"]), name: JSONValue.string(row["name"]), detail: JSONValue.string(row["complexId"]))
        }.filter { !$0.id.isEmpty }
        let floors = (object["floors"] as? [[String: Any]] ?? []).map { row in
            PlaceChoice(
                id: JSONValue.string(row["id"]),
                name: JSONValue.string(row["label"]),
                detail: JSONValue.string(row["buildingId"])
            )
        }.filter { !$0.id.isEmpty }
        let units = (object["units"] as? [[String: Any]] ?? []).map { row in
            PlaceChoice(
                id: JSONValue.string(row["id"]),
                name: JSONValue.string(row["name"]),
                detail: JSONValue.string(row["floorId"]),
                latitude: JSONValue.double(row["latitude"]) ?? 0,
                longitude: JSONValue.double(row["longitude"]) ?? 0
            )
        }.filter { !$0.id.isEmpty }
        return (buildings, floors, units)
    }

    static func places(token: String) async throws -> (places: [PlaceChoice], note: String) {
        let object = try await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/places"),
            method: "GET",
            body: nil,
            token: token
        )
        let rows = (object["places"] as? [[String: Any]] ?? []).map(placeChoice).filter { !$0.id.isEmpty }
        return (rows, propertyNote(object["property"] as? [String: Any]))
    }

    static func indoorRoute(token: String, body: [String: Any]) async throws -> IndoorLeg {
        let object = try await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/indoor/route"),
            method: "POST",
            body: body,
            token: token
        )
        return indoorLeg(object)
    }

    static func startTour(token: String, body: [String: Any]) async throws -> (tour: GuidedTour, leg: IndoorLeg) {
        let object = try await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/tours"),
            method: "POST",
            body: body,
            token: token
        )
        guard let tour = tourRun(object["tour"] as? [String: Any]) else {
            throw ApiError.message("The tour could not be started.")
        }
        return (tour, indoorLeg(object))
    }

    static func tourEvent(token: String, tourId: String, body: [String: Any]) async throws -> (tour: GuidedTour, leg: IndoorLeg?) {
        let object = try await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/tours/\(tourId)/event"),
            method: "POST",
            body: body,
            token: token
        )
        guard let tour = tourRun(object["tour"] as? [String: Any]) else {
            throw ApiError.message("The tour could not be updated.")
        }
        let leg = object["leg"] as? [String: Any]
        return (tour, leg == nil ? nil : indoorLeg(leg!))
    }

    static func navigate(token: String, body: [String: Any]) async throws -> NavPlan {
        let object = try await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/navigate"),
            method: "POST",
            body: body,
            token: token
        )
        return try navPlan(object)
    }

    static func complete(token: String, sessionId: String, event: String, visitor: String) async {
        guard !sessionId.isEmpty else { return }
        _ = try? await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/navigate/\(sessionId)/complete"),
            method: "POST",
            body: ["event": event, "visitorLabel": visitor],
            token: token
        )
    }

    static func progress(token: String, sessionId: String, pointId: String, indoorIndex: Int, visitor: String) async {
        guard !sessionId.isEmpty else { return }
        _ = try? await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/navigate/\(sessionId)/progress"),
            method: "POST",
            body: ["pointId": pointId, "indoorIndex": indoorIndex, "visitorLabel": visitor],
            token: token
        )
    }

    static func dwell(token: String, body: [String: Any]) async {
        _ = try? await send(
            url: AppConfig.apiBase.appendingPathComponent("api/v1/tracking/dwell"),
            method: "POST",
            body: body,
            token: token
        )
    }

    private static func propertyHit(_ row: [String: Any]) -> PropertyHit? {
        let id = JSONValue.string(row["propertyId"])
        if id.isEmpty { return nil }
        return PropertyHit(
            propertyId: id,
            name: JSONValue.string(row["name"]),
            address: JSONValue.string(row["address"]),
            city: JSONValue.string(row["city"]),
            code: JSONValue.string(row["code"]),
            distanceM: JSONValue.double(row["distanceM"]).map { Int($0.rounded()) }
        )
    }

    private static func navPlan(_ object: [String: Any]) throws -> NavPlan {
        let outdoor = object["outdoor"] as? [String: Any] ?? [:]
        let weather = object["weather"] as? [String: Any] ?? [:]
        let traffic = outdoor["traffic"] as? [String: Any] ?? [:]
        let destination = object["destination"] as? [String: Any] ?? [:]
        let journey = object["journey"] as? [String: Any] ?? [:]
        let destLat = JSONValue.double(destination["latitude"]) ?? 0
        let destLng = JSONValue.double(destination["longitude"]) ?? 0
        let entrance = object["entrance"] as? [String: Any] ?? outdoor["entrance"] as? [String: Any] ?? [:]
        let entranceLat = JSONValue.double(entrance["latitude"])
        let entranceLng = JSONValue.double(entrance["longitude"])
        let destinationPoint = CLLocationCoordinate2D(latitude: destLat, longitude: destLng)
        let entrancePoint = (entranceLat != nil && entranceLng != nil)
            ? CLLocationCoordinate2D(latitude: entranceLat!, longitude: entranceLng!)
            : nil
        let steps = keepCampusSteps(
            DemoJourney.prepare((journey["steps"] as? [[String: Any]] ?? []).enumerated().map { index, row in
                navStep(row, fallbackId: "step-\(index)")
            }),
            destination: destinationPoint,
            entrance: entrancePoint
        )
        let originRow = object["origin"] as? [String: Any] ?? [:]
        let originLat = JSONValue.double(originRow["latitude"])
        let originLng = JSONValue.double(originRow["longitude"])
        var path = coordinates(from: outdoor["geometry"])
        let walk = object["walk"] as? [String: Any] ?? outdoor["walk"] as? [String: Any] ?? [:]
        let walkPath = coordinates(from: walk["geometry"])
        let driveProfile = JSONValue.string(outdoor["profile"]).lowercased()
        let walkOnly = driveProfile == "foot" || ((outdoor["steps"] as? [[String: Any]] ?? []).isEmpty && walkPath.count > 1)
        if walkOnly, walkPath.count > 1 {
            path = walkPath
        } else if path.count <= 1, walkPath.count > 1 {
            path = walkPath
        }
        let inside = object["insideRoute"] as? [String: Any] ?? [:]
        let insideStops = inside["stops"] as? [[String: Any]] ?? []
        let insidePath = insideStops.compactMap { row -> CLLocationCoordinate2D? in
            guard let lat = JSONValue.double(row["latitude"]), let lng = JSONValue.double(row["longitude"]) else { return nil }
            if abs(lat) > 90 || abs(lng) > 180 || (lat == 0 && lng == 0) { return nil }
            return CLLocationCoordinate2D(latitude: lat, longitude: lng)
        }
        let indoor = object["indoor"] as? [String: Any] ?? [:]
        let indoorExit = indoor["exit"] as? [String: Any] ?? [:]
        let map3d = object["map3d"] as? [String: Any] ?? [:]
        var campusPoints: [CampusPoint] = []
        for rows in [
            insideStops,
            indoor["stops"] as? [[String: Any]] ?? [],
            indoorExit["stops"] as? [[String: Any]] ?? [],
            map3d["locations"] as? [[String: Any]] ?? [],
            map3d["routeStops"] as? [[String: Any]] ?? [],
            map3d["exitRouteStops"] as? [[String: Any]] ?? [],
        ] {
            campusPoints.append(contentsOf: campusPointsFrom(rows))
        }
        for step in steps where step.phase == "indoor" {
            campusPoints.append(CampusPoint(
                name: step.stopName.isEmpty ? "mapped point" : step.stopName,
                latitude: step.latitude,
                longitude: step.longitude
            ))
        }
        campusPoints = campusPoints.filter { point in
            onCampus(latitude: point.latitude, longitude: point.longitude, destination: destinationPoint, entrance: entrancePoint)
        }
        return NavPlan(
            sessionId: JSONValue.string(object["sessionId"]),
            distanceMiles: JSONValue.double(outdoor["distanceMiles"]) ?? 0,
            durationMinutes: JSONValue.double(outdoor["durationMinutes"]) ?? 0,
            traffic: JSONValue.string(traffic["level"]).isEmpty ? "Unknown" : JSONValue.string(traffic["level"]),
            weather: JSONValue.string(weather["summary"]),
            temperatureF: JSONValue.double(weather["temperatureF"]),
            path: path.isEmpty ? [CLLocationCoordinate2D(latitude: destLat, longitude: destLng)] : path,
            insidePath: insidePath,
            campusPoints: campusPoints,
            steps: steps,
            entrance: entrancePoint,
            origin: (originLat != nil && originLng != nil)
                ? CLLocationCoordinate2D(latitude: originLat!, longitude: originLng!)
                : (path.first ?? CLLocationCoordinate2D(latitude: destLat, longitude: destLng)),
            destinationName: JSONValue.string(destination["label"]),
            destination: CLLocationCoordinate2D(latitude: destLat, longitude: destLng)
        )
    }

    /// Drop indoor exit steps that belong to another building. Those survey pins
    /// sit within 45 m of a live start and otherwise replace the road maneuvers.
    private static func keepCampusSteps(_ steps: [NavStep], destination: CLLocationCoordinate2D, entrance: CLLocationCoordinate2D?) -> [NavStep] {
        steps.filter { step in
            guard step.phase == "indoor" else { return true }
            let exitCue = step.indoorKind == "exit"
                || step.instruction.range(of: #"^start inside at |^exit at "#, options: [.regularExpression, .caseInsensitive]) != nil
            guard exitCue else { return true }
            return onCampus(latitude: step.latitude, longitude: step.longitude, destination: destination, entrance: entrance)
        }
    }

    private static func onCampus(latitude: Double, longitude: Double, destination: CLLocationCoordinate2D, entrance: CLLocationCoordinate2D?) -> Bool {
        guard latitude.isFinite, longitude.isFinite, !(latitude == 0 && longitude == 0) else { return false }
        let here = CLLocation(latitude: latitude, longitude: longitude)
        let campusM: CLLocationDistance = 2500
        if here.distance(from: CLLocation(latitude: destination.latitude, longitude: destination.longitude)) <= campusM {
            return true
        }
        if let entrance {
            return here.distance(from: CLLocation(latitude: entrance.latitude, longitude: entrance.longitude)) <= campusM
        }
        return false
    }

    private static func campusPointsFrom(_ rows: [[String: Any]]) -> [CampusPoint] {
        rows.compactMap { row in
            guard let lat = JSONValue.double(row["latitude"]), let lng = JSONValue.double(row["longitude"]) else { return nil }
            if abs(lat) > 90 || abs(lng) > 180 || (lat == 0 && lng == 0) { return nil }
            let name = JSONValue.string(row["name"])
            return CampusPoint(name: name.isEmpty ? "mapped point" : name, latitude: lat, longitude: lng)
        }
    }

    private static func navStep(_ row: [String: Any], fallbackId: String) -> NavStep {
        let kind = JSONValue.string(row["indoorKind"])
        let phase = JSONValue.string(row["phase"])
        return NavStep(
            id: JSONValue.string(row["id"]).isEmpty ? fallbackId : JSONValue.string(row["id"]),
            phase: phase,
            instruction: JSONValue.string(row["instruction"]),
            latitude: JSONValue.double(row["latitude"]) ?? 0,
            longitude: JSONValue.double(row["longitude"]) ?? 0,
            distanceM: JSONValue.double(row["distanceM"]) ?? 0,
            stopId: JSONValue.string(row["stopId"]),
            floorLabel: JSONValue.string(row["floorLabel"]),
            floorId: JSONValue.string(row["floorId"]),
            stopName: JSONValue.string(row["stopName"]),
            indoorKind: kind.isEmpty && phase == "indoor" ? "enter" : kind,
            maneuver: JSONValue.string(row["maneuver"]),
            title: JSONValue.string(row["title"])
        )
    }

    private static func coordinates(from geometry: Any?) -> [CLLocationCoordinate2D] {
        let container = geometry as? [String: Any]
        let pairs = container?["coordinates"] as? [[Any]] ?? geometry as? [[Any]] ?? []
        return pairs.compactMap { pair in
            guard pair.count >= 2, let lng = JSONValue.double(pair[0]), let lat = JSONValue.double(pair[1]) else { return nil }
            if abs(lat) > 90 || abs(lng) > 180 { return nil }
            return CLLocationCoordinate2D(latitude: lat, longitude: lng)
        }
    }

    private static func send(url: URL, method: String, body: [String: Any]?, token: String?) async throws -> [String: Any] {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 35
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let object = (try? JSONValue.object(from: data)) ?? [:]
        if !(200...299).contains(status) {
            let message = JSONValue.string(object["error"])
            throw ApiError.message(message.isEmpty ? "Request failed (\(status))." : message)
        }
        return object
    }

    private static func placeChoice(_ row: [String: Any]) -> PlaceChoice {
        PlaceChoice(
            id: JSONValue.string(row["id"]),
            name: JSONValue.string(row["name"]),
            detail: JSONValue.string(row["floorId"]),
            latitude: JSONValue.double(row["latitude"]) ?? 0,
            longitude: JSONValue.double(row["longitude"]) ?? 0,
            kind: JSONValue.string(row["type"]),
            floorLabel: JSONValue.string(row["floorLabel"]),
            buildingName: JSONValue.string(row["buildingName"]),
            details: JSONValue.string(row["details"]),
            photoUrl: JSONValue.string(row["photoUrl"]),
            floorPlanUrl: JSONValue.string(row["floorPlanUrl"]),
            amenities: JSONValue.string(row["amenities"]),
            instructions: JSONValue.string(row["instructions"]),
            accessible: row["accessible"] as? Bool ?? false,
            available: row["available"] as? Bool ?? true
        )
    }

    private static func propertyNote(_ row: [String: Any]?) -> String {
        guard let row else { return "" }
        return [JSONValue.string(row["instructions"]), JSONValue.string(row["amenities"]), JSONValue.string(row["details"])]
            .filter { !$0.isEmpty }
            .joined(separator: "\n")
    }

    private static func indoorLeg(_ object: [String: Any]) -> IndoorLeg {
        let steps = DemoJourney.prepare((object["steps"] as? [[String: Any]] ?? []).enumerated().map { index, row in
            var step = navStep(row, fallbackId: "in-\(index)")
            if step.phase.isEmpty { step.phase = "indoor" }
            return step
        })
        let floors = (object["floors"] as? [[String: Any]] ?? []).map { row in
            FloorMap(
                id: JSONValue.string(row["id"]),
                label: JSONValue.string(row["label"]),
                buildingName: JSONValue.string(row["buildingName"]),
                floorPlanUrl: JSONValue.string(row["floorPlanUrl"]),
                points: (row["points"] as? [[String: Any]] ?? []).map(placeChoice)
            )
        }
        let destination = (object["destination"] as? [String: Any]).map(placeChoice)
        return IndoorLeg(
            steps: steps,
            floors: floors,
            place: destination,
            askConfirm: object["askConfirm"] as? Bool ?? false,
            sessionId: JSONValue.string(object["sessionId"]),
            propertyNote: propertyNote(object["property"] as? [String: Any])
        )
    }

    private static func tourRun(_ row: [String: Any]?) -> GuidedTour? {
        guard let row else { return nil }
        let id = JSONValue.string(row["id"])
        if id.isEmpty { return nil }
        let stops = (row["stops"] as? [[String: Any]] ?? []).map { stop in
            GuidedStop(
                id: JSONValue.string(stop["id"]),
                name: JSONValue.string(stop["name"]),
                floorLabel: JSONValue.string(stop["floorLabel"]),
                buildingName: JSONValue.string(stop["buildingName"]),
                status: JSONValue.string(stop["status"]),
                dwellSec: Int(JSONValue.double(stop["dwellSec"]) ?? 0)
            )
        }
        return GuidedTour(
            id: id,
            status: JSONValue.string(row["status"]),
            stops: stops,
            completed: Int(JSONValue.double(row["completed"]) ?? 0),
            pending: Int(JSONValue.double(row["pending"]) ?? 0),
            skipped: Int(JSONValue.double(row["skipped"]) ?? 0)
        )
    }
}
