import CoreLocation
import Foundation
import UIKit

enum VisitScreen: String {
    case profile
    case home
    case destination
    case navigating
    case summary
}

@MainActor
final class VisitStore: ObservableObject {
    @Published var screen: VisitScreen = .profile
    @Published var name = ""
    @Published var phone = ""
    @Published var query = ""
    @Published var results: [PropertyHit] = []
    @Published var recents: [PropertyHit] = []
    @Published var nearby: PropertyHit?
    @Published var property: PropertyHit?
    @Published var buildings: [PlaceChoice] = []
    @Published var floors: [PlaceChoice] = []
    @Published var units: [PlaceChoice] = []
    @Published var buildingId = ""
    @Published var floorId = ""
    @Published var unitId = ""
    @Published var travelMode = "walk"
    @Published var plan: NavPlan?
    @Published var stepIndex = 0
    @Published var campus = false
    @Published var showCampusButton = false
    @Published var voiceOn = true
    @Published var busy = false
    @Published var scanning = false
    @Published var message: String?
    @Published var userFix: CLLocation?
    @Published var places: [PlaceChoice] = []
    @Published var accessible = false
    @Published var needsConfirm = false
    @Published var arrived = false
    @Published var arrival: PlaceChoice?
    @Published var tour: GuidedTour?
    @Published var propertyNote = ""
    @Published var choosingPlace = false
    @Published var floorMaps: [FloorMap] = []

    let locator = VisitLocator()
    private let voice = DirectionVoice()
    private var visitorId = ""
    private var token = ""
    private var searchTask: Task<Void, Never>?
    private var offRouteStreak = 0
    private var modeStreak = 0
    private var rerouting = false
    private var lastReroute = Date.distantPast
    private var spokenStep = ""
    private var campusStarted: Date?
    private var legStarted: Date?
    private var advancing = false
    private var confirmed = false
    private var arrivedAt: Date?
    private var dwellTimer: Timer?
    private var reachedStops = Set<String>()
    private var lastNearby = Date.distantPast

    var visitorName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    var floorsForBuilding: [PlaceChoice] { floors.filter { $0.detail == buildingId } }
    var unitsForFloor: [PlaceChoice] {
        if floorId.isEmpty { return buildings.isEmpty ? units : [] }
        return units.filter { $0.detail == floorId }
    }
    var selectedUnit: PlaceChoice? { units.first { $0.id == unitId } }
    var currentStep: NavStep? {
        guard let plan, plan.steps.indices.contains(stepIndex) else { return nil }
        return plan.steps[stepIndex]
    }

    var guideStep: NavStep? {
        guard let plan else { return nil }
        if campus { return currentStep }
        if let step = currentStep, step.phase != "indoor" { return step }
        return plan.steps.first { $0.phase != "indoor" } ?? currentStep
    }

    init() {
        let defaults = UserDefaults.standard
        visitorId = defaults.string(forKey: "keiros.visitor.id") ?? ""
        if visitorId.isEmpty {
            visitorId = UUID().uuidString
            defaults.set(visitorId, forKey: "keiros.visitor.id")
        }
        name = defaults.string(forKey: "keiros.visitor.name") ?? ""
        phone = defaults.string(forKey: "keiros.visitor.phone") ?? ""
        voiceOn = defaults.object(forKey: "keiros.voice") as? Bool ?? true
        if let data = defaults.data(forKey: "keiros.recents"),
           let saved = try? JSONDecoder().decode([PropertyHit].self, from: data) {
            recents = saved
        }
        screen = visitorName.isEmpty ? .profile : .home
        locator.onUpdate = { [weak self] location in
            Task { @MainActor in self?.ingest(location) }
        }
        if locator.authorized {
            locator.startWatch()
        }
    }

    func saveProfile() {
        let trimmed = visitorName
        guard !trimmed.isEmpty else {
            message = "Enter your name to continue."
            return
        }
        name = trimmed
        phone = phone.trimmingCharacters(in: .whitespacesAndNewlines)
        let defaults = UserDefaults.standard
        defaults.set(visitorId, forKey: "keiros.visitor.id")
        defaults.set(name, forKey: "keiros.visitor.name")
        defaults.set(phone, forKey: "keiros.visitor.phone")
        screen = .home
        message = nil
        let id = visitorId
        let savedName = name
        let savedPhone = phone
        Task {
            do {
                try await KeirosClient.saveVisitor(id: id, name: savedName, phone: savedPhone)
            } catch {
                await MainActor.run { self.message = "Saved on this iPhone. It will sync when the connection is back." }
            }
        }
    }

    func editProfile() {
        screen = .profile
    }

    func setQuery(_ value: String) {
        query = value
        searchTask?.cancel()
        let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.count >= 2 else {
            results = []
            return
        }
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 350_000_000)
            if Task.isCancelled { return }
            do {
                let found = try await KeirosClient.search(text)
                if Task.isCancelled { return }
                await MainActor.run {
                    if self.query.trimmingCharacters(in: .whitespacesAndNewlines) == text {
                        self.results = found
                        if found.isEmpty { self.message = "No property matches that name or address." }
                        else { self.message = nil }
                    }
                }
            } catch {
                await MainActor.run { self.message = error.localizedDescription }
            }
        }
    }

    func useMyLocation() {
        message = nil
        locator.requestWhenInUse()
        if locator.authorized {
            locator.startWatch()
            if let fix = locator.latest { ingest(fix) }
        }
    }

    func openHit(_ hit: PropertyHit) {
        Task { await unlock(code: hit.code, propertyId: hit.propertyId, remember: hit) }
    }

    func openScan(_ raw: String) {
        scanning = false
        let parsed = ScanLink.read(raw)
        guard !parsed.code.isEmpty || !parsed.propertyId.isEmpty else {
            message = "That QR is not a Keiros property code."
            return
        }
        Task { await unlock(code: parsed.code, propertyId: parsed.propertyId, remember: nil) }
    }

    func selectBuilding(_ id: String) {
        buildingId = id
        let nextFloors = floorsForBuilding
        floorId = nextFloors.count == 1 ? nextFloors[0].id : ""
        unitId = ""
        if nextFloors.count == 1 { selectFloor(floorId) }
    }

    func selectFloor(_ id: String) {
        floorId = id
        let nextUnits = unitsForFloor
        unitId = nextUnits.count == 1 ? nextUnits[0].id : ""
    }

    func selectUnit(_ id: String) {
        unitId = id
        guard let unit = units.first(where: { $0.id == id }) else { return }
        if floorId.isEmpty { floorId = unit.detail }
        if buildingId.isEmpty, let floor = floors.first(where: { $0.id == unit.detail }) {
            buildingId = floor.detail
        }
    }

    func setMode(_ mode: String) {
        guard mode == "walk" || mode == "drive" else { return }
        let changed = travelMode != mode
        travelMode = mode
        locator.setMode(mode)
        if changed, plan != nil { Task { await reroute(reason: mode) } }
    }

    func toggleVoice() {
        voiceOn.toggle()
        UserDefaults.standard.set(voiceOn, forKey: "keiros.voice")
        if !voiceOn { voice.stop() }
    }

    func startTrip() {
        guard !unitId.isEmpty else {
            message = "Choose where you are going."
            return
        }
        locator.requestWhenInUse()
        if locator.authorization == .authorizedWhenInUse {
            locator.requestAlways()
        }
        guard let origin = locator.latest ?? userFix else {
            message = "Turn on location so the route can start from where you are."
            locator.requestWhenInUse()
            return
        }
        busy = true
        message = nil
        let body = navigateBody(origin: origin)
        Task {
            do {
                let next = try await KeirosClient.navigate(token: token, body: body)
                await MainActor.run {
                    self.plan = next
                    self.stepIndex = 0
                    self.campus = false
                    self.showCampusButton = false
                    self.reachedStops = []
                    self.arrived = false
                    self.needsConfirm = false
                    self.choosingPlace = false
                    self.tour = nil
                    self.screen = .navigating
                    self.busy = false
                    self.locator.setMode(self.travelMode)
                    self.locator.startTrip()
                    UIApplication.shared.isIdleTimerDisabled = true
                    self.speakCurrent(force: true)
                }
            } catch {
                await MainActor.run {
                    self.busy = false
                    self.message = error.localizedDescription
                }
            }
        }
    }

    func enterCampus() {
        campus = true
        showCampusButton = false
        travelMode = "walk"
        locator.setMode("walk")
        if let index = plan?.steps.firstIndex(where: { $0.phase == "indoor" }) {
            stepIndex = index
        }
        campusStarted = Date()
        legStarted = Date()
        needsConfirm = (userFix?.horizontalAccuracy ?? 99) > 28
        confirmed = !needsConfirm
        speakCurrent(force: true)
        sendDwell(event: "enter")
        dwellTimer?.invalidate()
        dwellTimer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.sendDwell(event: "heartbeat") }
        }
    }

    func endTrip(arrived: Bool) {
        let session = plan?.sessionId ?? ""
        let access = token
        let visitor = visitorName
        dwellTimer?.invalidate()
        dwellTimer = nil
        if campus { sendDwell(event: arrived ? "complete" : "leave") }
        campus = false
        campusStarted = nil
        legStarted = nil
        self.arrived = false
        needsConfirm = false
        choosingPlace = false
        tour = nil
        voice.stop()
        locator.stopTrip()
        UIApplication.shared.isIdleTimerDisabled = false
        plan = nil
        screen = property == nil ? .home : .destination
        Task { await KeirosClient.complete(token: access, sessionId: session, event: arrived ? "arrived" : "superseded", visitor: visitor) }
    }

    private func unlock(code: String, propertyId: String, remember: PropertyHit?) async {
        await MainActor.run {
            self.busy = true
            self.message = nil
        }
        do {
            let opened = try await KeirosClient.open(code: code, propertyId: propertyId)
            let tree = try await KeirosClient.hierarchy(token: opened.token)
            let loaded = try? await KeirosClient.places(token: opened.token)
            await MainActor.run {
                self.token = opened.token
                var hit = opened.property
                if hit.code.isEmpty { hit.code = code }
                if hit.name.isEmpty { hit.name = remember?.name ?? "Property" }
                self.property = hit
                self.remember(hit)
                self.buildings = tree.buildings
                self.floors = tree.floors
                self.units = tree.units
                self.places = loaded?.places ?? []
                self.propertyNote = loaded?.note ?? ""
                self.buildingId = ""
                self.floorId = ""
                self.unitId = ""
                self.busy = false
                if tree.units.isEmpty {
                    self.message = "This property is not ready for navigation yet."
                    self.screen = .home
                    return
                }
                self.screen = .destination
                if tree.buildings.count == 1 { self.selectBuilding(tree.buildings[0].id) }
            }
        } catch {
            await MainActor.run {
                self.busy = false
                self.message = error.localizedDescription
            }
        }
    }

    private func remember(_ hit: PropertyHit) {
        recents.removeAll { $0.propertyId == hit.propertyId }
        recents.insert(hit, at: 0)
        if recents.count > 5 { recents = Array(recents.prefix(5)) }
        if let data = try? JSONEncoder().encode(recents) {
            UserDefaults.standard.set(data, forKey: "keiros.recents")
        }
    }

    private func navigateBody(origin: CLLocation) -> [String: Any] {
        [
            "complexId": property?.propertyId ?? "",
            "buildingId": buildingId,
            "floorId": floorId,
            "unitId": unitId,
            "startMode": "live",
            "originLatitude": origin.coordinate.latitude,
            "originLongitude": origin.coordinate.longitude,
            "originLabel": "Current location",
            "travelMode": travelMode,
            "visitorLabel": visitorName,
            "source": "TOUR_APP",
            "accessible": accessible,
        ]
    }

    private func positionBody(destinationId: String) -> [String: Any] {
        var body: [String: Any] = [
            "destinationLocationId": destinationId,
            "accessible": accessible,
            "visitorLabel": visitorName,
            "sessionId": plan?.sessionId ?? "",
        ]
        if let fix = userFix {
            body["latitude"] = fix.coordinate.latitude
            body["longitude"] = fix.coordinate.longitude
        }
        return body
    }

    func goTo(placeId: String, originId: String? = nil) {
        guard !placeId.isEmpty else { return }
        busy = true
        message = nil
        var body = positionBody(destinationId: placeId)
        if let originId { body["originLocationId"] = originId }
        let access = token
        Task {
            do {
                let leg = try await KeirosClient.indoorRoute(token: access, body: body)
                await MainActor.run {
                    self.busy = false
                    self.choosingPlace = false
                    self.needsConfirm = false
                    self.apply(leg)
                }
            } catch {
                await MainActor.run {
                    self.busy = false
                    self.message = error.localizedDescription
                }
            }
        }
    }

    func confirmHere(_ placeId: String) {
        let pending = tour?.stops.first { $0.status == "pending" }?.id ?? ""
        let destination = !pending.isEmpty ? pending : (arrival?.id ?? unitId)
        guard !destination.isEmpty else {
            needsConfirm = false
            return
        }
        goTo(placeId: destination, originId: placeId)
    }

    func startTour() {
        locator.requestWhenInUse()
        busy = true
        message = nil
        var body = positionBody(destinationId: "")
        body.removeValue(forKey: "destinationLocationId")
        let chosen = places.filter { ["Unit", "Room", "Amenity", "Pool", "Gym"].contains($0.kind) && $0.available }.map(\.id)
        if !chosen.isEmpty { body["locationIds"] = chosen }
        let access = token
        Task {
            do {
                let started = try await KeirosClient.startTour(token: access, body: body)
                await MainActor.run {
                    self.busy = false
                    self.tour = started.tour
                    self.apply(started.leg)
                }
            } catch {
                await MainActor.run {
                    self.busy = false
                    self.message = error.localizedDescription
                }
            }
        }
    }

    func advanceTour(_ action: String) {
        guard let tour, !advancing else { return }
        let stopId = tour.stops.first { $0.status == "pending" }?.id ?? arrival?.id ?? ""
        guard !stopId.isEmpty else { return }
        advancing = true
        let dwell = arrivedAt.map { Int(Date().timeIntervalSince($0)) } ?? 0
        let access = token
        Task {
            do {
                let next = try await KeirosClient.tourEvent(
                    token: access,
                    tourId: tour.id,
                    body: ["action": action, "locationId": stopId, "dwellSec": dwell]
                )
                await MainActor.run {
                    self.advancing = false
                    self.tour = next.tour
                    if next.tour.status == "complete" || next.leg == nil {
                        self.arrived = true
                        self.dwellTimer?.invalidate()
                        self.dwellTimer = nil
                        self.locator.stopTrip()
                        UIApplication.shared.isIdleTimerDisabled = false
                        self.screen = .summary
                        self.speak("Tour complete.", force: true)
                    } else if let leg = next.leg {
                        self.apply(leg)
                    }
                }
            } catch {
                await MainActor.run {
                    self.advancing = false
                    self.message = error.localizedDescription
                }
            }
        }
    }

    func revisit(_ placeId: String) {
        guard let tour else {
            goTo(placeId: placeId)
            return
        }
        advancing = true
        let access = token
        Task {
            do {
                let next = try await KeirosClient.tourEvent(
                    token: access,
                    tourId: tour.id,
                    body: ["action": "revisit", "locationId": placeId, "dwellSec": 0]
                )
                await MainActor.run {
                    self.advancing = false
                    self.tour = next.tour
                    if let leg = next.leg { self.apply(leg) }
                }
            } catch {
                await MainActor.run {
                    self.advancing = false
                    self.message = error.localizedDescription
                }
            }
        }
    }

    func closeSummary() {
        tour = nil
        arrived = false
        screen = property == nil ? .home : .destination
    }

    private func apply(_ leg: IndoorLeg) {
        let outdoor = plan?.steps.filter { $0.phase != "indoor" } ?? []
        let steps = campus ? leg.steps : outdoor + leg.steps
        let session = leg.sessionId.isEmpty ? (plan?.sessionId ?? "") : leg.sessionId
        plan = NavPlan(
            sessionId: session,
            distanceMiles: plan?.distanceMiles ?? 0,
            durationMinutes: plan?.durationMinutes ?? 0,
            traffic: plan?.traffic ?? "",
            weather: plan?.weather ?? "",
            temperatureF: plan?.temperatureF,
            path: plan?.path ?? [],
            steps: steps.isEmpty ? leg.steps : steps,
            entrance: plan?.entrance,
            destinationName: leg.place?.name ?? plan?.destinationName ?? "",
            destination: plan?.destination ?? CLLocationCoordinate2D(latitude: leg.place?.latitude ?? 0, longitude: leg.place?.longitude ?? 0)
        )
        floorMaps = leg.floors
        arrival = leg.place
        if !leg.propertyNote.isEmpty { propertyNote = leg.propertyNote }
        needsConfirm = leg.askConfirm
        confirmed = !leg.askConfirm
        arrived = false
        arrivedAt = nil
        campus = true
        showCampusButton = false
        reachedStops = []
        legStarted = Date()
        if campusStarted == nil { campusStarted = Date() }
        if let index = plan?.steps.firstIndex(where: { $0.phase == "indoor" }) { stepIndex = index }
        screen = .navigating
        locator.setMode("walk")
        locator.startTrip()
        UIApplication.shared.isIdleTimerDisabled = true
        speakCurrent(force: true)
        if dwellTimer == nil {
            dwellTimer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.sendDwell(event: "heartbeat") }
            }
        }
    }

    private func ingest(_ location: CLLocation) {
        userFix = location
        if screen == .home, Date().timeIntervalSince(lastNearby) > 20 {
            lastNearby = Date()
            let latitude = location.coordinate.latitude
            let longitude = location.coordinate.longitude
            Task {
                if let match = try? await KeirosClient.nearby(latitude: latitude, longitude: longitude) {
                    await MainActor.run { if self.screen == .home { self.nearby = match } }
                }
            }
        }
        guard screen == .navigating, let plan else { return }
        follow(location, plan: plan)
    }

    private func noteSpeed(_ inferred: String) {
        guard inferred != travelMode else {
            modeStreak = 0
            return
        }
        modeStreak += 1
        if modeStreak >= 2 {
            travelMode = inferred
            modeStreak = 0
            locator.setMode(inferred)
            Task { await reroute(reason: inferred) }
        }
    }

    private func follow(_ location: CLLocation, plan: NavPlan) {
        if location.speed >= 0 {
            let inferred = location.speed >= 2.2 ? "drive" : (location.speed < 1.3 ? "walk" : travelMode)
            noteSpeed(inferred)
        }
        if campus {
            followIndoor(location, plan: plan)
            return
        }

        let outdoor = plan.steps.enumerated().filter { $0.element.phase != "indoor" }
        if let next = outdoor.first(where: { $0.offset >= stepIndex }) {
            let point = CLLocation(latitude: next.element.latitude, longitude: next.element.longitude)
            let gate: CLLocationDistance = travelMode == "drive" ? 45 : 22
            if location.distance(from: point) <= gate, next.offset != stepIndex {
                stepIndex = next.offset
                speakCurrent(force: false)
            }
        }

        let offLimit: CLLocationDistance = travelMode == "drive" ? 70 : 35
        if distance(from: location, to: plan.path) > offLimit {
            offRouteStreak += 1
            if offRouteStreak >= 2 { Task { await reroute(reason: travelMode) } }
        } else {
            offRouteStreak = 0
        }

        let nearEntrance = plan.entrance.map { location.distance(from: CLLocation(latitude: $0.latitude, longitude: $0.longitude)) < 25 } ?? false
        let indoorAhead = plan.steps.contains { $0.phase == "indoor" }
        let handoff = currentStep?.instruction.range(of: "continue inside", options: .caseInsensitive) != nil
        let indoorsNow = currentStep?.phase == "indoor"
        showCampusButton = indoorAhead && (nearEntrance || handoff || indoorsNow)
        if indoorAhead && (nearEntrance || indoorsNow) {
            enterCampus()
        }
    }

    private func followIndoor(_ location: CLLocation, plan: NavPlan) {
        if location.horizontalAccuracy > 28, !confirmed { needsConfirm = true }
        let indoor = plan.steps.enumerated().filter { $0.element.phase == "indoor" }
        guard !indoor.isEmpty else { return }
        for row in indoor where row.offset >= stepIndex {
            let point = CLLocation(latitude: row.element.latitude, longitude: row.element.longitude)
            if location.distance(from: point) <= 12 {
                if row.offset != stepIndex {
                    stepIndex = row.offset
                    speakCurrent(force: false)
                }
                let key = row.element.stopId.isEmpty ? row.element.id : row.element.stopId
                if reachedStops.insert(key).inserted {
                    let index = indoor.firstIndex { $0.offset == row.offset } ?? 0
                    let access = token
                    let session = plan.sessionId
                    let visitor = visitorName
                    Task { await KeirosClient.progress(token: access, sessionId: session, pointId: key, indoorIndex: index, visitor: visitor) }
                }
                if row.offset == indoor.last?.offset, !arrived {
                    arrived = true
                    needsConfirm = false
                    let match = places.first { $0.id == key }
                    if let match { arrival = match }
                    message = "You have arrived."
                    arrivedAt = Date()
                    speak("You have arrived.", force: true)
                }
                break
            }
        }
    }

    private func reroute(reason: String) async {
        guard !rerouting, let origin = userFix, let current = plan else { return }
        if Date().timeIntervalSince(lastReroute) < 8 { return }
        rerouting = true
        lastReroute = Date()
        offRouteStreak = 0
        let previous = current.sessionId
        let access = token
        let visitor = visitorName
        await KeirosClient.complete(token: access, sessionId: previous, event: "superseded", visitor: visitor)
        var body = navigateBody(origin: origin)
        body["travelMode"] = reason
        do {
            let next = try await KeirosClient.navigate(token: access, body: body)
            await MainActor.run {
                self.plan = next
                self.stepIndex = self.campus ? (next.steps.firstIndex { $0.phase == "indoor" } ?? 0) : 0
                self.rerouting = false
                self.speakCurrent(force: true)
            }
        } catch {
            await MainActor.run {
                self.rerouting = false
                self.message = error.localizedDescription
            }
        }
    }

    private func speakCurrent(force: Bool) {
        guard let line = guideStep?.instruction, !line.isEmpty else { return }
        speak(line, force: force)
    }

    private func speak(_ line: String, force: Bool) {
        guard voiceOn else { return }
        if !force && line == spokenStep { return }
        spokenStep = line
        voice.speak(VoiceGuide.cue(current: line, distanceMeters: nil, upcoming: nil), force: force)
    }

    private func sendDwell(event: String) {
        guard let plan else { return }
        let placeId = currentStep?.stopId.isEmpty == false ? currentStep!.stopId : (arrival?.id ?? unitId)
        guard !placeId.isEmpty else { return }
        let zone = places.first { $0.id == placeId }?.name ?? selectedUnit?.name ?? "Inside"
        let seconds = legStarted.map { Int(Date().timeIntervalSince($0)) } ?? campusStarted.map { Int(Date().timeIntervalSince($0)) } ?? 0
        let body: [String: Any] = [
            "locationId": placeId,
            "zone": zone,
            "sessionId": plan.sessionId,
            "event": event,
            "dwellSec": seconds,
            "propertyId": property?.propertyId ?? "",
            "propertyName": property?.name ?? "",
        ]
        let access = token
        Task { await KeirosClient.dwell(token: access, body: body) }
    }

    private func distance(from location: CLLocation, to path: [CLLocationCoordinate2D]) -> CLLocationDistance {
        guard path.count >= 2 else {
            return path.first.map { location.distance(from: CLLocation(latitude: $0.latitude, longitude: $0.longitude)) } ?? .greatestFiniteMagnitude
        }
        var best = CLLocationDistance.greatestFiniteMagnitude
        for index in 1..<path.count {
            let start = path[index - 1]
            let end = path[index]
            for step in 0...6 {
                let t = Double(step) / 6
                let lat = start.latitude + (end.latitude - start.latitude) * t
                let lng = start.longitude + (end.longitude - start.longitude) * t
                best = min(best, location.distance(from: CLLocation(latitude: lat, longitude: lng)))
            }
        }
        return best
    }
}

enum ScanLink {
    static func read(_ raw: String) -> (code: String, propertyId: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let parts = URLComponents(string: text)?.queryItems {
            let code = parts.first { $0.name.caseInsensitiveCompare("code") == .orderedSame }?.value ?? ""
            let propertyId = parts.first { $0.name.caseInsensitiveCompare("propertyId") == .orderedSame }?.value ?? ""
            if !code.isEmpty || !propertyId.isEmpty {
                return (code.uppercased(), propertyId)
            }
        }
        return (text.uppercased(), "")
    }
}

final class VisitLocator: NSObject, ObservableObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    var onUpdate: ((CLLocation) -> Void)?
    private(set) var latest: CLLocation?
    private var trip = false

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.distanceFilter = 8
        manager.pausesLocationUpdatesAutomatically = false
    }

    var authorization: CLAuthorizationStatus { manager.authorizationStatus }
    var authorized: Bool {
        authorization == .authorizedAlways || authorization == .authorizedWhenInUse
    }

    func requestWhenInUse() {
        if authorization == .notDetermined { manager.requestWhenInUseAuthorization() }
    }

    func requestAlways() {
        if authorization == .authorizedWhenInUse { manager.requestAlwaysAuthorization() }
    }

    func startWatch() {
        guard authorized else { return }
        manager.startUpdatingLocation()
    }

    func setMode(_ mode: String) {
        manager.activityType = mode == "drive" ? .automotiveNavigation : .fitness
        manager.distanceFilter = mode == "drive" ? 12 : 4
    }

    func startTrip() {
        trip = true
        manager.desiredAccuracy = kCLLocationAccuracyBestForNavigation
        if authorization == .authorizedAlways {
            manager.allowsBackgroundLocationUpdates = true
            manager.showsBackgroundLocationIndicator = true
        }
        manager.startUpdatingLocation()
    }

    func stopTrip() {
        trip = false
        manager.allowsBackgroundLocationUpdates = false
        manager.stopUpdatingLocation()
        if authorized { manager.startUpdatingLocation() }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        if authorized { manager.startUpdatingLocation() }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last, location.horizontalAccuracy >= 0, location.horizontalAccuracy < 80 else { return }
        latest = location
        onUpdate?(location)
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}
}
