import Foundation
import CoreGraphics
import CoreLocation

struct OutdoorRoute: Equatable {
    var originLat: Double
    var originLng: Double
    var parkingLat: Double
    var parkingLng: Double
    var entranceLat: Double
    var entranceLng: Double
    var drivePath: [(Double, Double)]
    var walkPath: [(Double, Double)]

    static func == (lhs: OutdoorRoute, rhs: OutdoorRoute) -> Bool {
        lhs.originLat == rhs.originLat && lhs.parkingLat == rhs.parkingLat && lhs.entranceLat == rhs.entranceLat
    }

    static func startingMilesAway(_ miles: Double, from base: OutdoorRoute) -> OutdoorRoute {
        let originLat = base.entranceLat - (miles / 69.0)
        let originLng = base.entranceLng
        func mix(_ a: Double, _ b: Double, _ t: Double) -> Double { a + (b - a) * t }
        let drive = [0.0, 0.25, 0.5, 0.75, 1.0].map { t in
            (mix(originLat, base.parkingLat, t), mix(originLng, base.parkingLng, t))
        }
        var copy = base
        copy.originLat = originLat
        copy.originLng = originLng
        copy.drivePath = drive
        return copy
    }
}

enum Geo {
    static func meters(_ lat1: Double, _ lng1: Double, _ lat2: Double, _ lng2: Double) -> Double {
        CLLocation(latitude: lat1, longitude: lng1).distance(from: CLLocation(latitude: lat2, longitude: lng2))
    }

    static func formatDistance(_ meters: Double) -> String {
        let miles = meters / 1609.344
        if miles >= 0.2 {
            return String(format: miles >= 10 ? "%.0f mi" : "%.1f mi", miles)
        }
        return "\(Int((meters * 3.28084).rounded())) ft"
    }

    static func formatEta(_ seconds: Double) -> String {
        let minutes = max(1, Int((seconds / 60).rounded()))
        if minutes >= 60 {
            let hours = minutes / 60
            let remain = minutes % 60
            return remain == 0 ? "\(hours) hr" : "\(hours) hr \(remain) min"
        }
        return "\(minutes) min"
    }

    static func isPlaced(_ latitude: Double, _ longitude: Double) -> Bool {
        abs(latitude) > 0.01 || abs(longitude) > 0.01
    }

    /// East/north meters from an anchor. This is the same frame for stops and the phone, so distances on the floor match the ground.
    static func eastNorth(latitude: Double, longitude: Double, anchorLat: Double, anchorLng: Double) -> (east: Double, north: Double) {
        let east = (longitude - anchorLng) * 111_320 * cos(anchorLat * .pi / 180)
        let north = (latitude - anchorLat) * 111_320
        return (east, north)
    }

    static func slabPoint(latitude: Double, longitude: Double, anchorLat: Double, anchorLng: Double, width: CGFloat, depth: CGFloat, metersPerUnit: CGFloat = 10) -> CGPoint {
        let offset = eastNorth(latitude: latitude, longitude: longitude, anchorLat: anchorLat, anchorLng: anchorLng)
        let x = width / 2 + CGFloat(offset.east) / metersPerUnit
        let y = 0.35 + CGFloat(offset.north) / metersPerUnit
        return CGPoint(
            x: min(width - 0.2, max(0.2, x)),
            y: min(depth - 0.2, max(0.15, y))
        )
    }
}

struct PropertyTour: Equatable {
    var propertyId: String
    var buildingName: String
    var floors: [FloorInfo]
    var units: [TourUnit]
    var stops: [TourStop]
    var journey: [JourneyStep]
    var facilities: [Facility]
    var filters: [(String, String)]
    var outdoor: OutdoorRoute

    static func == (lhs: PropertyTour, rhs: PropertyTour) -> Bool { lhs.propertyId == rhs.propertyId && lhs.stops.count == rhs.stops.count }

    func estimateMinutes() -> Int { max(12, Int((Double(stops.count) * 2.5).rounded(.down)) + 6) }
}

struct PropertyMeta: Equatable {
    var code: String
    var propertyId: String
    var name: String
    var city: String
    var state: String
    var address: String
    var buildings: Int
}

struct AccessScan {
    var propertyId: String
    var code: String
    var propertyName: String
}

struct TourUnit: Equatable, Identifiable {
    var id: String
    var name: String
    var type: String
    var buildingName: String
    var floorId: String
    var floorLabel: String
    var floorLevel: Int
    var latitude: Double = 0
    var longitude: Double = 0
}

struct TourStop: Equatable, Identifiable {
    var id: String
    var unit: TourUnit
    var title: String
    var blurb: String
    var order: Int
    var floorId: String
    var floorLabel: String
    var role: String
}

struct FloorInfo: Equatable, Identifiable {
    var id: String
    var label: String
    var level: Int
}

struct JourneyStep: Equatable, Identifiable {
    var id: String
    var phase: String
    var instruction: String
    var latitude: Double = 41.8874
    var longitude: Double = -87.6236
    var stopId: String?
}

struct Facility: Equatable, Identifiable {
    var id: String
    var name: String
    var type: String = ""
}

struct DoorResult: Equatable {
    var facilityName: String
    var granted: Bool
    var message: String
}

enum Photos {
    static let splash = "https://images.unsplash.com/photo-1545324418-cc1a3fa10c00?auto=format&fit=crop&w=1200&q=80"
    static let campus = "https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?auto=format&fit=crop&w=1200&q=80"
    static let lobby = "https://images.unsplash.com/photo-1497366216548-37526070297c?auto=format&fit=crop&w=1200&q=80"
    static let unit = "https://images.unsplash.com/photo-1502672260266-1c1ef2d93688?auto=format&fit=crop&w=1000&q=80"
    static let amenity = "https://images.unsplash.com/photo-1571902943202-507ec2618e8f?auto=format&fit=crop&w=1000&q=80"
    static let pool = "https://images.unsplash.com/photo-1576013551627-0cc20b96c2a7?auto=format&fit=crop&w=1000&q=80"
    static let parking = "https://images.unsplash.com/photo-1506521781263-d8422e82f27a?auto=format&fit=crop&w=1000&q=80"
    static let night = "https://images.unsplash.com/photo-1449844908441-8829872d2607?auto=format&fit=crop&w=1200&q=80"

    static func forType(_ type: String, name: String = "") -> String {
        let hay = "\(type) \(name)".lowercased()
        if hay.contains("pool") { return pool }
        if hay.contains("gym") || hay.contains("fitness") { return amenity }
        if hay.contains("park") { return parking }
        if hay.contains("lobby") || hay.contains("leas") || hay.contains("office") || hay.contains("club") { return lobby }
        return unit
    }
}

enum DemoTour {
    static let demoCode = "OC-CHI-2026"

    static let properties: [PropertyMeta] = [
        PropertyMeta(code: "OC-CHI-2026", propertyId: "cpx-001", name: "Orion Complex", city: "Chicago", state: "IL", address: "1200 N Michigan Ave, Chicago, IL", buildings: 2),
        PropertyMeta(code: "HM-BOS-RETAIL", propertyId: "cpx-002", name: "Harbor Mall Campus", city: "Boston", state: "MA", address: "88 Seaport Blvd, Boston, MA", buildings: 1),
        PropertyMeta(code: "SMC-DEN-PAT", propertyId: "cpx-004", name: "Summit Medical Campus", city: "Denver", state: "CO", address: "2550 E 17th Ave, Denver, CO", buildings: 2),
    ]

    static let floors: [FloorInfo] = [
        FloorInfo(id: "f1", label: "Ground", level: 1),
        FloorInfo(id: "f2", label: "Level 2", level: 2),
        FloorInfo(id: "f3", label: "Level 3", level: 3),
    ]

    static let entranceLat = 41.8876
    static let entranceLng = -87.6239
    static let parkingLat = 41.8884
    static let parkingLng = -87.6248

    private static func placed(north: Double, east: Double) -> (Double, Double) {
        let latitude = entranceLat + north / 111_320
        let longitude = entranceLng + east / (111_320 * cos(entranceLat * .pi / 180))
        return (latitude, longitude)
    }

    static let units: [TourUnit] = {
        let lobby = placed(north: 8, east: 0)
        let leasing = placed(north: 10, east: 14)
        let fitness = placed(north: 18, east: -12)
        let pool = placed(north: 24, east: 8)
        let club = placed(north: 16, east: 18)
        let home301 = placed(north: 20, east: -16)
        let home302 = placed(north: 20, east: -6)
        return [
            TourUnit(id: "u1", name: "Main Lobby", type: "lobby", buildingName: "Tower A", floorId: "f1", floorLabel: "Ground", floorLevel: 1, latitude: lobby.0, longitude: lobby.1),
            TourUnit(id: "u2", name: "Leasing Office", type: "leasing", buildingName: "Tower A", floorId: "f1", floorLabel: "Ground", floorLevel: 1, latitude: leasing.0, longitude: leasing.1),
            TourUnit(id: "u3", name: "Fitness Center", type: "gym", buildingName: "Tower A", floorId: "f2", floorLabel: "Level 2", floorLevel: 2, latitude: fitness.0, longitude: fitness.1),
            TourUnit(id: "u4", name: "Pool Deck", type: "pool", buildingName: "Tower A", floorId: "f2", floorLabel: "Level 2", floorLevel: 2, latitude: pool.0, longitude: pool.1),
            TourUnit(id: "u5", name: "Clubhouse", type: "club", buildingName: "Tower A", floorId: "f2", floorLabel: "Level 2", floorLevel: 2, latitude: club.0, longitude: club.1),
            TourUnit(id: "u6", name: "Model Home 301", type: "unit", buildingName: "Tower A", floorId: "f3", floorLabel: "Level 3", floorLevel: 3, latitude: home301.0, longitude: home301.1),
            TourUnit(id: "u7", name: "Model Home 302", type: "unit", buildingName: "Tower A", floorId: "f3", floorLabel: "Level 3", floorLevel: 3, latitude: home302.0, longitude: home302.1),
            TourUnit(id: "u8", name: "Resident Parking", type: "parking", buildingName: "Garage", floorId: "f1", floorLabel: "Ground", floorLevel: 1, latitude: parkingLat, longitude: parkingLng),
        ]
    }()

    static let stops: [TourStop] = units.filter { $0.type != "parking" }.enumerated().map { index, unit in
        let onFloor = units.filter { $0.floorId == unit.floorId && $0.type != "parking" }.count
        let blurb: String
        if index == 0 {
            blurb = "Enter on \(unit.floorLabel), then we’ll visit every space floor by floor."
        } else if unit.type == "unit" {
            blurb = "\(unit.floorLabel) · home on this floor."
        } else {
            blurb = "\(unit.floorLabel) · stop on this level · \(onFloor) spaces."
        }
        return TourStop(id: unit.id, unit: unit, title: unit.name, blurb: blurb, order: index + 1, floorId: unit.floorId, floorLabel: unit.floorLabel, role: index == 0 ? "entry" : "inside")
    }

    static let originLat = 41.8920
    static let originLng = -87.6290

    static let drivePath: [(Double, Double)] = [
        (originLat, originLng), (41.8912, -87.6274), (41.8901, -87.6262), (41.8892, -87.6254), (parkingLat, parkingLng),
    ]
    static let walkPath: [(Double, Double)] = [
        (parkingLat, parkingLng), (41.8880, -87.6244), (entranceLat, entranceLng),
    ]

    static let journey: [JourneyStep] = [
        JourneyStep(id: "s1", phase: "drive", instruction: "Drive to the nearest parking and leave the car.", latitude: 41.8901, longitude: -87.6262),
        JourneyStep(id: "s2", phase: "walk", instruction: "Leave the car and walk to the main lobby entrance.", latitude: entranceLat, longitude: entranceLng),
        JourneyStep(id: "s3", phase: "indoor", instruction: "Enter through the lobby doors and check in.", latitude: units[0].latitude, longitude: units[0].longitude, stopId: "u1"),
        JourneyStep(id: "s4", phase: "indoor", instruction: "Continue to the leasing office on this floor.", latitude: units[1].latitude, longitude: units[1].longitude, stopId: "u2"),
        JourneyStep(id: "s5", phase: "indoor", instruction: "Take the elevator to Level 2 and enter the fitness center.", latitude: units[2].latitude, longitude: units[2].longitude, stopId: "u3"),
        JourneyStep(id: "s6", phase: "indoor", instruction: "Walk across Level 2 to the pool deck.", latitude: units[3].latitude, longitude: units[3].longitude, stopId: "u4"),
        JourneyStep(id: "s7", phase: "indoor", instruction: "Step into the clubhouse beside the pool.", latitude: units[4].latitude, longitude: units[4].longitude, stopId: "u5"),
        JourneyStep(id: "s8", phase: "indoor", instruction: "Go up to Level 3 and enter Model Home 301.", latitude: units[5].latitude, longitude: units[5].longitude, stopId: "u6"),
        JourneyStep(id: "s9", phase: "indoor", instruction: "Finish at Model Home 302 next door.", latitude: units[6].latitude, longitude: units[6].longitude, stopId: "u7"),
    ]

    static let facilities: [Facility] = [
        Facility(id: "door_lobby", name: "Main Lobby"),
        Facility(id: "door_gym", name: "Fitness Center"),
        Facility(id: "door_pool", name: "Pool Deck"),
        Facility(id: "door_pkg", name: "Resident Parking Gate"),
        Facility(id: "door_club", name: "Clubhouse"),
    ]

    static let filters: [(String, String)] = [
        ("all", "All"), ("unit", "Homes"), ("gym", "Gym"), ("pool", "Pool"), ("club", "Club"), ("park", "Parking"),
    ]

    static func propertyFor(_ raw: String) -> PropertyMeta? {
        let code = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased().replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression)
        return properties.first { $0.code == code }
    }

    static func propertyForId(_ propertyId: String) -> PropertyMeta? {
        properties.first { $0.propertyId == propertyId.trimmingCharacters(in: .whitespacesAndNewlines) }
    }

    static func parseScan(_ raw: String) -> AccessScan {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        var propertyId = ""
        var code = ""
        var propertyName = ""
        let normalized = text.replacingOccurrences(of: "keiros://", with: "https://keiros.local/", options: .caseInsensitive)
        if let components = URLComponents(string: normalized) {
            propertyId = components.queryItems?.first { $0.name.caseInsensitiveCompare("propertyId") == .orderedSame }?.value?.trimmingCharacters(in: .whitespaces) ?? ""
            code = components.queryItems?.first { $0.name.caseInsensitiveCompare("code") == .orderedSame }?.value?.trimmingCharacters(in: .whitespaces) ?? ""
            propertyName = components.queryItems?.first { $0.name.caseInsensitiveCompare("property") == .orderedSame }?.value?.trimmingCharacters(in: .whitespaces) ?? ""
        }
        if propertyId.isEmpty, let match = text.range(of: "[?&]propertyId=([^&#\\s]+)", options: .regularExpression) {
            let chunk = String(text[match])
            propertyId = chunk.components(separatedBy: "=").dropFirst().joined(separator: "=").removingPercentEncoding ?? ""
        }
        if code.isEmpty {
            code = text.uppercased().replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression)
        }
        return AccessScan(propertyId: propertyId, code: code.uppercased().replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression), propertyName: propertyName)
    }

    static let pack = PropertyTour(
        propertyId: "cpx-001",
        buildingName: "Tower A",
        floors: floors,
        units: units,
        stops: stops,
        journey: journey,
        facilities: facilities,
        filters: filters,
        outdoor: OutdoorRoute(
            originLat: originLat, originLng: originLng,
            parkingLat: parkingLat, parkingLng: parkingLng,
            entranceLat: entranceLat, entranceLng: entranceLng,
            drivePath: drivePath, walkPath: walkPath
        )
    )
}

enum TourBuilder {
    static func fromFirebase(propertyId: String, buildings: [[String: Any]], floors: [[String: Any]], locations: [[String: Any]]) -> PropertyTour? {
        struct RawPlace {
            var id: String
            var name: String
            var type: String
            var buildingName: String
            var floorId: String
            var floorLabel: String
            var lat: Double
            var lng: Double
            var elevation: Double
        }
        let places: [RawPlace] = locations.compactMap { loc in
            guard let lat = doubleValue(loc["latitude"]), let lng = doubleValue(loc["longitude"]) else { return nil }
            let id = stringValue(loc["id"])
            if id.isEmpty { return nil }
            return RawPlace(
                id: id,
                name: stringValue(loc["name"]).isEmpty ? "Place" : stringValue(loc["name"]),
                type: normalize(stringValue(loc["type"])),
                buildingName: stringValue(loc["buildingName"]).isEmpty ? "Building" : stringValue(loc["buildingName"]),
                floorId: stringValue(loc["floorId"]),
                floorLabel: stringValue(loc["floorLabel"]).isEmpty ? "Floor" : stringValue(loc["floorLabel"]),
                lat: lat, lng: lng,
                elevation: doubleValue(loc["elevation"]) ?? 0
            )
        }
        if places.isEmpty { return nil }
        var floorRows = floors.compactMap { row -> FloorInfo? in
            let id = stringValue(row["id"])
            if id.isEmpty || !places.contains(where: { $0.floorId == id }) { return nil }
            return FloorInfo(id: id, label: stringValue(row["label"]).isEmpty ? "Floor" : stringValue(row["label"]), level: intValue(row["level"]) ?? 0)
        }.sorted { $0.level < $1.level }
        if floorRows.isEmpty {
            var seen = Set<String>()
            floorRows = places.compactMap { place in
                if seen.contains(place.floorId) { return nil }
                seen.insert(place.floorId)
                return FloorInfo(id: place.floorId, label: place.floorLabel, level: 0)
            }
        }
        let levelOf = Dictionary(uniqueKeysWithValues: floorRows.map { ($0.id, $0.level) })
        let buildingName = stringValue(buildings.first?["name"]).isEmpty
            ? (Dictionary(grouping: places, by: \.buildingName).max { $0.value.count < $1.value.count }?.key ?? "Building")
            : stringValue(buildings.first?["name"])
        let units = places.map { place in
            TourUnit(id: place.id, name: place.name, type: place.type, buildingName: place.buildingName, floorId: place.floorId, floorLabel: place.floorLabel, floorLevel: levelOf[place.floorId] ?? 0, latitude: place.lat, longitude: place.lng)
        }
        let highlights = places.filter { $0.type != "parking" && $0.type != "path" }
            .sorted { a, b in
                let pa = priority(a.type), pb = priority(b.type)
                if pa != pb { return pa < pb }
                let la = levelOf[a.floorId] ?? 0, lb = levelOf[b.floorId] ?? 0
                if la != lb { return la < lb }
                return a.name < b.name
            }
        var chosen: [RawPlace] = []
        for place in highlights where ["lobby", "entry", "amenity", "gym", "pool", "club"].contains(place.type) { chosen.append(place) }
        for place in highlights where place.type == "unit" || place.type == "room" {
            if chosen.filter({ $0.type == "unit" || $0.type == "room" }).count < 4 { chosen.append(place) }
        }
        if chosen.isEmpty { chosen = Array(highlights.prefix(6)) }
        var seenIds = Set<String>()
        chosen = chosen.filter { seenIds.insert($0.id).inserted }
            .sorted {
                let la = levelOf[$0.floorId] ?? 0, lb = levelOf[$1.floorId] ?? 0
                return la == lb ? $0.name < $1.name : la < lb
            }
        chosen = Array(chosen.prefix(10))
        let stops: [TourStop] = chosen.enumerated().map { index, place in
            let unit = units.first { $0.id == place.id }!
            return TourStop(id: place.id, unit: unit, title: place.name, blurb: "\(place.floorLabel) · \(place.buildingName)", order: index + 1, floorId: place.floorId, floorLabel: place.floorLabel, role: index == 0 ? "entry" : "inside")
        }
        let entrance = chosen.first ?? places.min { $0.elevation < $1.elevation }!
        let parkings = places.filter { $0.type == "parking" }
        let parkingPool = parkings.isEmpty ? places : parkings
        guard let parking = parkingPool.min(by: {
            Geo.meters($0.lat, $0.lng, entrance.lat, entrance.lng) < Geo.meters($1.lat, $1.lng, entrance.lat, entrance.lng)
        }) else { return nil }
        let originLat = entrance.lat - 0.006
        let originLng = entrance.lng - 0.004
        let outdoor = OutdoorRoute(
            originLat: originLat, originLng: originLng,
            parkingLat: parking.lat, parkingLng: parking.lng,
            entranceLat: entrance.lat, entranceLng: entrance.lng,
            drivePath: [(originLat, originLng), ((originLat + parking.lat) / 2, (originLng + parking.lng) / 2), (parking.lat, parking.lng)],
            walkPath: [(parking.lat, parking.lng), ((parking.lat + entrance.lat) / 2, (parking.lng + entrance.lng) / 2), (entrance.lat, entrance.lng)]
        )
        var journey: [JourneyStep] = [
            JourneyStep(id: "drive", phase: "drive", instruction: "Drive to the nearest parking and leave the car.", latitude: (originLat + parking.lat) / 2, longitude: (originLng + parking.lng) / 2),
            JourneyStep(id: "walk", phase: "walk", instruction: "Leave the car and walk to \(entrance.name).", latitude: entrance.lat, longitude: entrance.lng),
        ]
        journey.append(contentsOf: stops.map { JourneyStep(id: $0.id, phase: "indoor", instruction: "Continue to \($0.title) on \($0.floorLabel).", latitude: $0.unit.latitude, longitude: $0.unit.longitude, stopId: $0.id) })
        let doors = places.filter { ["door", "lobby", "entry", "gym", "pool", "parking", "amenity"].contains($0.type) }
        var doorSeen = Set<String>()
        let uniqueDoors = doors.filter { doorSeen.insert($0.name).inserted }.prefix(6)
        let facilities: [Facility] = uniqueDoors.isEmpty
            ? stops.prefix(4).map { Facility(id: $0.id, name: $0.title, type: $0.unit.type) }
            : uniqueDoors.map { Facility(id: $0.id, name: $0.name, type: $0.type) }
        var filters: [(String, String)] = [("all", "All")]
        if units.contains(where: { $0.type == "unit" || $0.type == "room" }) { filters.append(("unit", "Places")) }
        if units.contains(where: { $0.type == "gym" }) { filters.append(("gym", "Gym")) }
        if units.contains(where: { $0.type == "pool" }) { filters.append(("pool", "Pool")) }
        if units.contains(where: { $0.type == "amenity" || $0.type == "lobby" }) { filters.append(("amenity", "Amenities")) }
        if units.contains(where: { $0.type == "parking" }) { filters.append(("park", "Parking")) }
        var shown = floorRows.filter { floor in stops.contains { $0.floorId == floor.id } || units.contains { $0.floorId == floor.id } }
        if shown.count > 12 { shown = shown.filter { floor in stops.contains { $0.floorId == floor.id } } }
        return PropertyTour(propertyId: propertyId, buildingName: buildingName, floors: shown.isEmpty ? Array(floorRows.prefix(8)) : shown, units: units, stops: stops, journey: journey, facilities: facilities, filters: filters, outdoor: outdoor)
    }

    private static func normalize(_ type: String) -> String {
        switch type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "unit": return "unit"
        case "room": return "room"
        case "lobby": return "lobby"
        case "gym": return "gym"
        case "pool": return "pool"
        case "parking": return "parking"
        case "amenity": return "amenity"
        case "entry", "exit", "door": return "entry"
        case "elevator", "stairs", "corridor": return "path"
        default:
            let trimmed = type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return trimmed.isEmpty ? "room" : trimmed
        }
    }

    private static func priority(_ type: String) -> Int {
        switch type {
        case "lobby", "entry": return 0
        case "amenity", "gym", "pool", "club": return 1
        case "unit", "room": return 2
        default: return 3
        }
    }

    static func stringValue(_ value: Any?) -> String {
        if let text = value as? String { return text }
        if let number = value as? NSNumber { return number.stringValue }
        return ""
    }

    static func doubleValue(_ value: Any?) -> Double? {
        if let number = value as? NSNumber { return number.doubleValue }
        if let text = value as? String { return Double(text) }
        return nil
    }

    static func intValue(_ value: Any?) -> Int? {
        if let number = value as? NSNumber { return number.intValue }
        if let text = value as? String {
            if let int = Int(text) { return int }
            if let dbl = Double(text) { return Int(dbl) }
            return nil
        }
        return nil
    }
}

/// Same journey rewrite API_DEMO applies after /navigate: stair cues, feet/miles, inside handoff.
enum DemoJourney {
    static func prepare(_ steps: [NavStep]) -> [NavStep] {
        withEntranceHandoff(withStairCues(steps))
    }

    static func formatDistanceM(_ meters: Double) -> String {
        if !meters.isFinite || meters < 0 { return "—" }
        let miles = meters / 1609.344
        if miles < 0.1 {
            if meters <= 0 { return "0 ft" }
            return "\(max(1, Int((miles * 5280).rounded()))) ft"
        }
        if miles < 10 { return String(format: "%.1f mi", miles) }
        return "\(Int(miles.rounded())) mi"
    }

    private static func withStairCues(_ steps: [NavStep]) -> [NavStep] {
        var next = steps
        var groups: [String: [Int]] = [:]
        for (index, step) in next.enumerated() where step.phase == "indoor" {
            let key = step.indoorKind.isEmpty ? "enter" : step.indoorKind
            groups[key, default: []].append(index)
        }
        for indexes in groups.values {
            for (pos, index) in indexes.enumerated() {
                let prev = pos > 0 ? next[indexes[pos - 1]] : nil
                let following = pos < indexes.count - 1 ? next[indexes[pos + 1]] : nil
                let here = stairLanding(stepCode(next[index]))
                let prevStair = prev.flatMap { stairLanding(stepCode($0)) }
                let nextStair = following.flatMap { stairLanding(stepCode($0)) }
                if let here, pos > 0, pos < indexes.count - 1 {
                    if prevStair == nil || prevStair?.column != here.column {
                        next[index].instruction = "Take the stairs"
                    } else if here.floor > (prevStair?.floor ?? 0) {
                        next[index].instruction = "Continue up the stairs"
                    } else if here.floor < (prevStair?.floor ?? 0) {
                        next[index].instruction = "Continue down the stairs"
                    } else {
                        next[index].instruction = "Continue on the stairs"
                    }
                    next[index].maneuver = "stairs"
                    next[index].title = "Inside · Stairs"
                    continue
                }
                if nextStair != nil, pos > 0, pos < indexes.count - 1 {
                    next[index].instruction = "Continue to the stairs"
                    next[index].maneuver = "stairs"
                    next[index].title = "Inside · Stairs"
                    continue
                }
                if next[index].maneuver == "stairs" || next[index].instruction.range(of: "stairs", options: .caseInsensitive) != nil {
                    continue
                }
                if let meters = meterStraight(next[index].instruction) {
                    next[index].instruction = "Go straight for \(straightDistancePhrase(meters))"
                    continue
                }
                if !mentionsSurveyCode(next[index]) { continue }
                let cue = plainWalkCue(next, indexes: indexes, pos: pos)
                next[index].instruction = cue.instruction
                next[index].title = cue.title
                next[index].maneuver = cue.maneuver
            }
        }
        return next
    }

    private static func withEntranceHandoff(_ steps: [NavStep]) -> [NavStep] {
        steps.enumerated().map { index, step in
            let indoorAfter = steps.enumerated().contains { laterIndex, later in laterIndex > index && later.phase == "indoor" }
            guard indoorAfter, looksLikeArrive(step) else { return step }
            if step.instruction.trimmingCharacters(in: .whitespacesAndNewlines) == "Now continue inside navigation" { return step }
            var next = step
            next.instruction = "Now continue inside navigation"
            next.maneuver = "continue"
            return next
        }
    }

    private static func looksLikeArrive(_ step: NavStep) -> Bool {
        let text = step.instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        return step.maneuver == "arrive"
            || text.range(of: #"^arrive at\b"#, options: [.regularExpression, .caseInsensitive]) != nil
            || text.range(of: "you have arrived", options: .caseInsensitive) != nil
            || text.range(of: "building entrance|already at the entrance|continue inside", options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func plainWalkCue(_ steps: [NavStep], indexes: [Int], pos: Int) -> (instruction: String, title: String, maneuver: String) {
        let step = steps[indexes[pos]]
        let prev = pos > 0 ? steps[indexes[pos - 1]] : nil
        let before = pos > 1 ? steps[indexes[pos - 2]] : nil
        let dist: Double
        if let prev, hasPoint(prev), hasPoint(step) {
            dist = metersBetween(prev, step)
        } else {
            dist = step.distanceM
        }
        if pos == indexes.count - 1 {
            return ("Arrive at your destination", "Inside · Arrive", "arrive")
        }
        if let before, let prev, hasPoint(before), hasPoint(prev), hasPoint(step) {
            let delta = signedTurn(bearingDeg(before, prev), bearingDeg(prev, step))
            if delta >= 25 { return ("Turn right", "Inside · Right", "right") }
            if delta <= -25 { return ("Turn left", "Inside · Left", "left") }
        }
        return ("Go straight for \(straightDistancePhrase(dist))", "Inside · Straight", "straight")
    }

    private static func straightDistancePhrase(_ distanceM: Double) -> String {
        let meters = distanceM.isFinite ? distanceM : 0
        let miles = meters / 1609.344
        if miles >= 0.1 {
            if miles < 10 { return String(format: "%.1f miles", miles) }
            return "\(Int(miles.rounded())) miles"
        }
        let feet = max(5, Int(((meters * 3.280839895) / 5.0).rounded()) * 5)
        return "\(feet) feet"
    }

    private static func meterStraight(_ instruction: String) -> Double? {
        let text = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let match = text.range(of: #"^Go straight for (\d+(?:\.\d+)?) meters?$"#, options: [.regularExpression, .caseInsensitive]) else { return nil }
        let number = text[match].split(separator: " ").dropFirst(3).first.map(String.init) ?? ""
        return Double(number)
    }

    private static func mentionsSurveyCode(_ step: NavStep) -> Bool {
        let name = step.stopName.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.range(of: #"^(S\d+|D\d+)$"#, options: [.regularExpression, .caseInsensitive]) != nil { return true }
        return "\(step.instruction) \(step.title)".range(of: #"\b[SD]\d+\b"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func stepCode(_ step: NavStep) -> String {
        if step.stopName.range(of: #"\bS\d+\b"#, options: [.regularExpression, .caseInsensitive]) != nil { return step.stopName }
        if let match = step.instruction.range(of: #"\b(S\d+)\b"#, options: [.regularExpression, .caseInsensitive]) {
            return String(step.instruction[match])
        }
        return step.stopName
    }

    private static func stairLanding(_ name: String) -> (floor: Int, column: Int)? {
        let text = name.uppercased()
        guard let match = text.range(of: #"\bS(\d)(\d{2})\b"#, options: .regularExpression) else { return nil }
        let code = String(text[match]).filter(\.isNumber)
        guard code.count == 3, let floor = Int(String(code.prefix(1))), let column = Int(String(code.suffix(2))) else { return nil }
        return (floor, column)
    }

    private static func hasPoint(_ step: NavStep) -> Bool {
        step.latitude.isFinite && step.longitude.isFinite && !(step.latitude == 0 && step.longitude == 0)
    }

    private static func metersBetween(_ a: NavStep, _ b: NavStep) -> Double {
        let dLat = (b.latitude - a.latitude) * 111_320
        let dLng = (b.longitude - a.longitude) * 111_320 * cos(a.latitude * .pi / 180)
        return hypot(dLat, dLng)
    }

    private static func bearingDeg(_ a: NavStep, _ b: NavStep) -> Double {
        let φ1 = a.latitude * .pi / 180
        let φ2 = b.latitude * .pi / 180
        let Δλ = (b.longitude - a.longitude) * .pi / 180
        let y = sin(Δλ) * cos(φ2)
        let x = cos(φ1) * sin(φ2) - sin(φ1) * cos(φ2) * cos(Δλ)
        return (atan2(y, x) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360)
    }

    private static func signedTurn(_ fromBearing: Double, _ toBearing: Double) -> Double {
        (toBearing - fromBearing + 540).truncatingRemainder(dividingBy: 360) - 180
    }
}

enum VoiceGuide {
    /// API_DEMO spokenCue: one short line, with “In N feet” or “In N miles” from the step distance.
    static func spokenCue(instruction: String, distanceMeters: Double?) -> String {
        let line = shortenForVoice(instruction)
        if line.isEmpty { return "" }
        let dist = approachingDistance(distanceMeters)
        if !dist.isEmpty && line.range(of: #"^(in |after |you have arrived|arrived|park here)"#, options: [.regularExpression, .caseInsensitive]) == nil {
            return "\(dist), \(lowerFirst(line))"
        }
        return capitalize(line)
    }

    static func demoCue(instruction: String, distanceMeters: Double?) -> String {
        spokenCue(instruction: instruction, distanceMeters: distanceMeters)
    }

    static func cue(current: String, distanceMeters: Double?, upcoming: String?) -> String {
        let now = soften(current)
        if now.isEmpty { return "" }
        let next = upcoming.map { soften($0) } ?? ""
        let arriving = now.range(of: "reached the parking|you're at|you're inside|you've arrived|park here", options: [.regularExpression, .caseInsensitive]) != nil
        let span = arriving ? "" : distancePhrase(distanceMeters ?? 0)
        let finished = finish(now)
        if !next.isEmpty && !span.isEmpty {
            return "\(finished) Follow this for \(span). Then, \(lowerFirst(next))."
        }
        if !next.isEmpty {
            return "\(finished) Then, \(lowerFirst(next))."
        }
        return finished
    }

    private static func soften(_ raw: String) -> String {
        var line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let swaps = [
            ("Start driving toward", "Let's head toward"),
            ("Head toward parking", "Let's head toward the nearest parking"),
            ("Let's head toward parking", "Let's head toward the nearest parking"),
            ("Continue toward parking", "Let's head toward the nearest parking"),
            ("Drive to the nearest parking and leave the car", "Let's head toward the nearest parking"),
            ("Drive to parking", "Let's head toward the nearest parking"),
            ("visitor parking", "the visitor parking"),
            ("garage parking", "the visitor parking"),
            ("Arrive at nearest parking", "You've reached the parking. You can leave the car here"),
            ("Arrive at the nearest parking", "You've reached the parking. You can leave the car here"),
            ("Leave the car and walk", "Leave the car, and walk over"),
            ("Walk from parking", "Leave the car, and walk"),
            ("Enter building", "You're inside. Head"),
            ("Take vertical access", "Take the stairs or elevator"),
            ("Go to", "Continue to"),
            ("Arrive at", "You've arrived at"),
        ]
        for (from, to) in swaps {
            line = line.replacingOccurrences(of: from, with: to, options: .caseInsensitive)
        }
        return line
    }

    private static func distancePhrase(_ meters: Double) -> String {
        approachingDistance(meters)
    }

    private static func approachingDistance(_ meters: Double?) -> String {
        guard let meters, meters.isFinite, meters >= 120 else { return "" }
        let miles = meters / 1609.344
        if miles < 0.1 {
            let feet = max(50, Int(((meters * 3.280839895) / 50.0).rounded()) * 50)
            return "In \(feet) feet"
        }
        if miles < 10 { return String(format: "In %.1f miles", miles) }
        return "In \(Int(miles.rounded())) miles"
    }

    /// Same shortenForVoice as API_DEMO/src/voiceGuide.ts.
    private static func shortenForVoice(_ instruction: String) -> String {
        var text = instruction.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "[—–]", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let stop = text.firstIndex(where: { ".!?".contains($0) }) {
            text = String(text[..<stop]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let match = text.range(of: #"^Go straight for (\d+(?:\.\d+)?) meters?$"#, options: [.regularExpression, .caseInsensitive]) {
            let number = text[match].split(separator: " ").dropFirst(3).first.map(String.init) ?? ""
            let meters = Double(number) ?? 0
            let miles = meters / 1609.344
            if miles >= 0.1 {
                text = miles < 10 ? String(format: "Go straight for %.1f miles", miles) : "Go straight for \(Int(miles.rounded())) miles"
            } else {
                let feet = max(5, Int(((meters * 3.280839895) / 5.0).rounded()) * 5)
                text = "Go straight for \(feet) feet"
            }
        }
        let swaps: [(String, String)] = [
            (#"^Start driving toward\s+"#, "Head toward "),
            (#"^Start driving onto\s+"#, "Head onto "),
            (#"^Start driving\b.*$"#, "Continue straight"),
            (#"^Depart via\s+"#, "Head out on "),
            (#"^Drive into the nearest parking.*$"#, "Enter parking"),
            (#"^Arrive at the nearest parking.*$"#, "You have arrived at parking"),
            (#"^Arrive at building entrance.*$"#, "Now continue inside navigation"),
            (#"^Park and leave the vehicle.*$"#, "Park here"),
            (#"^Leave the car and walk to the entrance.*$"#, "Walk to the entrance"),
            (#"^Leave parking and walk toward\s+"#, "Walk toward "),
            (#"^Walk toward\s+"#, "Walk toward "),
            (#"^Walk via\s+"#, "Walk on "),
            (#"^Walk along the path.*$"#, "Continue on the path"),
            (#"^Drive along the route.*$"#, "Continue on the route"),
            (#"^Continue walking.*$"#, "Continue straight"),
            (#"^Continue driving.*$"#, "Continue straight"),
            (#"^You're already at the entrance.*$"#, "Now continue inside navigation"),
            (#"^Now continue inside.*$"#, "Now continue inside navigation"),
            (#"^Continue inside.*$"#, "Now continue inside navigation"),
            (#"^Enter at\s+(.+?)(?:\s+and start.*)?$"#, "Enter $1"),
            (#"^Enter building at\s+(.+?)(?:\.|$)"#, "Enter $1"),
            (#"^Take the stairs to\s+(.+)$"#, "Stairs to $1"),
            (#"^Take the elevator to\s+(.+)$"#, "Elevator to $1"),
            (#"^Take vertical access to\s+([^,]+).*$"#, "Stairs to $1"),
            (#"^Go to the stairs.*?(?:for|to)\s+(.+)$"#, "Stairs to $1"),
            (#"^Go to the elevator.*?(?:for|to)\s+(.+)$"#, "Elevator to $1"),
            (#"^Turn left and arrive at\s+"#, "Arrive at "),
            (#"^Turn right and arrive at\s+"#, "Arrive at "),
            (#"^Arrive at your destination.*$"#, "You have arrived"),
            (#"^Arrive at\s+"#, "Arrive at "),
            (#"^Continue to\s+"#, "Continue to "),
            (#"^Turn left toward\s+"#, "Turn left to "),
            (#"^Turn right toward\s+"#, "Turn right to "),
            (#"^Bear left toward\s+"#, "Bear left to "),
            (#"^Bear right toward\s+"#, "Bear right to "),
            (#"^Go to\s+"#, "Go to "),
        ]
        for (pattern, replacement) in swaps {
            if text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil {
                text = text.replacingOccurrences(of: pattern, with: replacement, options: [.regularExpression, .caseInsensitive])
                break
            }
        }
        text = text
            .replacingOccurrences(of: #"\bvisitor\s*/\s*garage parking\b"#, with: "parking", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: #"\bnearest parking\b"#, with: "parking", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: "\\s{2,}", with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"[.\s]+$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        text = text
            .replacingOccurrences(of: #"\s*\(\d+\s*m\)"#, with: "", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: #"\s*·\s*up\b"#, with: "", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: "\\s{2,}", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if text.count > 48 {
            text = String(text.prefix(48)).replacingOccurrences(of: #"\s+\S*$"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return text
    }

    private static func capitalize(_ line: String) -> String {
        let clean = line.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        guard let first = clean.first else { return "" }
        return first.uppercased() + clean.dropFirst()
    }

    private static func finish(_ line: String) -> String {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        return trimmed.isEmpty ? "" : "\(trimmed)."
    }

    private static func lowerFirst(_ line: String) -> String {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "."))
        guard let first = trimmed.first else { return "" }
        return first.lowercased() + trimmed.dropFirst()
    }
}
