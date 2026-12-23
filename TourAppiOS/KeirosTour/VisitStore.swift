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
    @Published var searching = false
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
    @Published var previewing = false
    @Published var previewIndex = 0
    @Published var routeUpdating = false
    @Published var campus = false
    @Published var showCampusButton = false
    @Published var campusPrompt = false
    @Published var voiceOn = true
    @Published var busy = false
    @Published var scanning = false
    @Published var message: String?
    @Published var userFix: CLLocation?
    @Published var userHeading: Double = -1
    @Published var userAccuracy: Double = 15
    @Published var userSpeed: Double = -1
    @Published var campusPointName = ""
    @Published var campusHandoff = false
    @Published var stepRemainM: Double?
    @Published var places: [PlaceChoice] = []
    @Published var needsConfirm = false
    @Published var arrived = false
    @Published var arrival: PlaceChoice?
    @Published var tour: GuidedTour?
    @Published var tourNeedsRetry = false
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
    private var pendingModeReroute: String?
    private var spokenStep = ""
    private var spokenStepId = ""
    private var campusStarted: Date?
    private var campusPromptDismissed = false
    private var legStarted: Date?
    private var advancing = false
    private var confirmed = false
    private var arrivedAt: Date?
    private var dwellTimer: Timer?
    private var reachedStops = Set<String>()
    private var lastNearby = Date.distantPast
    private var modeHoldUntil = Date.distantPast
    private var campusSpoken = false
    private var tourAdvanceFailed = false
    private var prevMotionFix: CLLocation?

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
        if previewing, previewSteps.indices.contains(previewIndex) { return previewSteps[previewIndex] }
        if campus { return currentStep }
        if let step = currentStep, step.phase != "indoor" { return step }
        return plan.steps.first { $0.phase != "indoor" } ?? currentStep
    }

    /// Drive / Walk preview follows the outdoor maneuvers on the map.
    var previewSteps: [NavStep] {
        guard let plan else { return [] }
        if campus {
            let indoor = plan.steps.filter { $0.phase == "indoor" }
            return indoor.isEmpty ? plan.steps : indoor
        }
        let outdoor = plan.steps.filter { $0.phase != "indoor" }
        return outdoor.isEmpty ? plan.steps : outdoor
    }

    var previewStep: NavStep? {
        guard previewing, previewSteps.indices.contains(previewIndex) else { return nil }
        return previewSteps[previewIndex]
    }

    var previewNextStep: NavStep? {
        guard previewing, previewSteps.indices.contains(previewIndex + 1) else { return nil }
        return previewSteps[previewIndex + 1]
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
        locator.onHeading = { [weak self] heading in
            Task { @MainActor in
                guard let self else { return }
                if self.userSpeed >= 0.7, (self.userFix?.course ?? -1) >= 0 { return }
                self.userHeading = heading
            }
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
            searching = false
            if message == Self.noMatch { message = nil }
            return
        }
        searching = true
        message = nil
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 180_000_000)
            if Task.isCancelled { return }
            do {
                let found = try await KeirosClient.search(text)
                if Task.isCancelled { return }
                let ranked = Self.ranked(found, query: text)
                await MainActor.run {
                    guard self.query.trimmingCharacters(in: .whitespacesAndNewlines) == text else { return }
                    self.results = ranked
                    self.searching = false
                    self.message = ranked.isEmpty ? Self.noMatch : nil
                }
            } catch {
                await MainActor.run {
                    guard self.query.trimmingCharacters(in: .whitespacesAndNewlines) == text else { return }
                    self.searching = false
                    self.message = error.localizedDescription
                }
            }
        }
    }

    private static let noMatch = "No property matches that name or address."

    private static func ranked(_ hits: [PropertyHit], query: String) -> [PropertyHit] {
        let needle = query.lowercased()
        return hits.enumerated().sorted { left, right in
            let leftScore = matchScore(left.element, needle: needle)
            let rightScore = matchScore(right.element, needle: needle)
            if leftScore != rightScore { return leftScore < rightScore }
            return left.offset < right.offset
        }.map(\.element)
    }

    static func isSidewalkBuilding(_ name: String) -> Bool {
        name.trimmingCharacters(in: .whitespacesAndNewlines).range(of: #"^sidewalks?$"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func matchScore(_ hit: PropertyHit, needle: String) -> Int {
        let name = hit.name.lowercased()
        if name.hasPrefix(needle) { return 0 }
        if name.contains(needle) { return 1 }
        let place = "\(hit.address) \(hit.city)".lowercased()
        if place.hasPrefix(needle) { return 2 }
        return 3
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
        modeHoldUntil = Date().addingTimeInterval(90)
        guard changed, plan != nil else { return }
        pendingModeReroute = mode
        routeUpdating = true
        message = mode == "drive" ? "Finding the drive route…" : "Finding the walk route…"
        Task { await reroute(reason: mode, force: true) }
    }

    func startPreview() {
        guard !previewSteps.isEmpty else { return }
        previewing = true
        previewIndex = 0
        campusPrompt = false
        speakCurrent(force: true)
    }

    func previewMove(_ delta: Int) {
        guard previewing, !previewSteps.isEmpty else { return }
        previewIndex = min(max(0, previewIndex + delta), previewSteps.count - 1)
        speakCurrent(force: true)
    }

    func endPreview() {
        previewing = false
        speakCurrent(force: true)
    }

    func toggleVoice() {
        voiceOn.toggle()
        UserDefaults.standard.set(voiceOn, forKey: "keiros.voice")
        if !voiceOn {
            voice.stop()
            spokenStepId = ""
            return
        }
        speakCurrent(force: true)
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
                    self.previewing = false
                    self.previewIndex = 0
                    self.campus = false
                    self.showCampusButton = next.insidePath.count >= 2 || next.steps.contains { $0.phase == "indoor" }
                    self.campusPrompt = false
                    self.campusHandoff = false
                    self.campusPromptDismissed = false
                    self.campusSpoken = false
                    self.modeHoldUntil = Date().addingTimeInterval(90)
                    self.stepRemainM = next.steps.first?.distanceM
                    self.reachedStops = []
                    self.arrived = false
                    self.needsConfirm = false
                    self.choosingPlace = false
                    self.tour = nil
                    self.tourNeedsRetry = false
                    self.tourAdvanceFailed = false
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
        campusPrompt = false
        campusHandoff = false
        travelMode = "walk"
        locator.setMode("walk")
        previewing = false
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
        campusPrompt = false
        campusStarted = nil
        legStarted = nil
        previewing = false
        previewIndex = 0
        self.arrived = false
        needsConfirm = false
        choosingPlace = false
        tour = nil
        tourNeedsRetry = false
        tourAdvanceFailed = false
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
                self.buildings = tree.buildings.filter { !Self.isSidewalkBuilding($0.name) }
                self.floors = tree.floors.filter { floor in self.buildings.contains { $0.id == floor.detail } }
                self.units = tree.units.filter { unit in self.floors.contains { $0.id == unit.detail } }
                self.places = loaded?.places ?? []
                self.propertyNote = loaded?.note ?? ""
                self.buildingId = ""
                self.floorId = ""
                self.unitId = ""
                self.busy = false
                if self.units.isEmpty {
                    self.message = "This property is not ready for navigation yet."
                    self.screen = .home
                    return
                }
                self.screen = .destination
                if self.buildings.count == 1 { self.selectBuilding(self.buildings[0].id) }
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
            "accessible": false,
            "viaParking": false,
        ]
    }

    private func positionBody(destinationId: String) -> [String: Any] {
        var body: [String: Any] = [
            "destinationLocationId": destinationId,
            "accessible": false,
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
        if locator.authorization == .authorizedWhenInUse {
            locator.requestAlways()
        }
        let unitIds = units.map(\.id)
        guard !unitIds.isEmpty else {
            message = "This property has no mapped units to tour."
            return
        }
        guard locator.latest ?? userFix != nil else {
            message = "Turn on location so the tour can start from where you are."
            locator.requestWhenInUse()
            return
        }
        busy = true
        message = nil
        tourNeedsRetry = false
        tourAdvanceFailed = false
        var body = positionBody(destinationId: "")
        body.removeValue(forKey: "destinationLocationId")
        body["locationIds"] = unitIds
        let access = token
        Task {
            do {
                let started = try await KeirosClient.startTour(token: access, body: body)
                await MainActor.run {
                    self.tour = started.tour
                    self.beginTourLeg()
                }
            } catch {
                await MainActor.run {
                    self.busy = false
                    self.message = error.localizedDescription
                }
            }
        }
    }

    private func beginTourLeg() {
        guard let stop = tour?.stops.first(where: { $0.status == "pending" }) else {
            finishTour()
            return
        }
        guard let unit = units.first(where: { $0.id == stop.id }) else {
            busy = false
            tourNeedsRetry = true
            message = "The next tour stop is not a mapped unit."
            return
        }
        unitId = unit.id
        floorId = unit.detail
        if let floor = floors.first(where: { $0.id == unit.detail }) {
            buildingId = floor.detail
        }
        guard let origin = locator.latest ?? userFix else {
            busy = false
            tourNeedsRetry = true
            message = "Turn on location so the tour can start from where you are."
            locator.requestWhenInUse()
            return
        }
        busy = true
        tourNeedsRetry = false
        let keepCampus = campus && screen == .navigating
        let body = navigateBody(origin: origin)
        let access = token
        Task {
            do {
                let next = try await KeirosClient.navigate(token: access, body: body)
                await MainActor.run {
                    self.plan = next
                    self.previewing = false
                    self.previewIndex = 0
                    self.campusPrompt = false
                    self.campusHandoff = false
                    self.campusPromptDismissed = false
                    self.campusSpoken = false
                    self.modeHoldUntil = Date().addingTimeInterval(90)
                    self.reachedStops = []
                    self.arrived = false
                    self.arrivedAt = nil
                    self.needsConfirm = false
                    self.choosingPlace = false
                    self.screen = .navigating
                    self.busy = false
                    self.message = nil
                    self.tourNeedsRetry = false
                    if keepCampus {
                        self.campus = true
                        self.showCampusButton = false
                        self.travelMode = "walk"
                        self.locator.setMode("walk")
                        self.stepIndex = next.steps.firstIndex { $0.phase == "indoor" } ?? 0
                    } else {
                        self.campus = false
                        self.showCampusButton = next.insidePath.count >= 2 || next.steps.contains { $0.phase == "indoor" }
                        self.stepIndex = 0
                        self.locator.setMode(self.travelMode)
                    }
                    self.stepRemainM = next.steps.indices.contains(self.stepIndex) ? next.steps[self.stepIndex].distanceM : next.steps.first?.distanceM
                    self.locator.startTrip()
                    UIApplication.shared.isIdleTimerDisabled = true
                    self.speakCurrent(force: true)
                }
            } catch {
                await MainActor.run {
                    self.busy = false
                    self.tourNeedsRetry = self.tour != nil
                    self.message = error.localizedDescription
                }
            }
        }
    }

    func continueTour() {
        message = nil
        tourNeedsRetry = false
        if tourAdvanceFailed {
            tourAdvanceFailed = false
            advanceTour("arrive")
            return
        }
        beginTourLeg()
    }

    private func finishTour() {
        dwellTimer?.invalidate()
        dwellTimer = nil
        locator.stopTrip()
        UIApplication.shared.isIdleTimerDisabled = false
        arrived = true
        busy = false
        tourNeedsRetry = false
        tourAdvanceFailed = false
        screen = .summary
        speak("Tour completed", force: true)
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
                    self.tourAdvanceFailed = false
                    self.tour = next.tour
                    if next.tour.status == "complete" || next.tour.pending == 0 {
                        self.finishTour()
                    } else {
                        self.beginTourLeg()
                    }
                }
            } catch {
                await MainActor.run {
                    self.advancing = false
                    self.tourAdvanceFailed = true
                    self.tourNeedsRetry = true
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
                    self.screen = .navigating
                    self.beginTourLeg()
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
        tourNeedsRetry = false
        tourAdvanceFailed = false
        arrived = false
        campus = false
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
            insidePath: plan?.insidePath ?? [],
            campusPoints: plan?.campusPoints ?? [],
            steps: steps.isEmpty ? leg.steps : steps,
            entrance: plan?.entrance,
            origin: plan?.origin ?? CLLocationCoordinate2D(latitude: leg.place?.latitude ?? 0, longitude: leg.place?.longitude ?? 0),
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
        campusPrompt = false
        campusHandoff = false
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
        userAccuracy = location.horizontalAccuracy > 0 ? location.horizontalAccuracy : 15
        userSpeed = location.speed
        if location.course >= 0, location.speed >= 0.7 {
            userHeading = location.course
        }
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
        if previewing { return }
        updateRemain(location, plan: plan)
        follow(location, plan: plan)
    }

    private func noteSpeed(_ inferred: String) {
        if Date() < modeHoldUntil { return }
        guard inferred != travelMode else {
            modeStreak = 0
            return
        }
        modeStreak += 1
        let need = inferred == "walk" ? 1 : 2
        if modeStreak >= need {
            travelMode = inferred
            modeStreak = 0
            locator.setMode(inferred)
            Task { await reroute(reason: inferred) }
        }
    }

    private func inferTravelMode(_ location: CLLocation) -> String {
        var derived: Double?
        if let prev = prevMotionFix {
            let dt = location.timestamp.timeIntervalSince(prev.timestamp)
            if dt >= 0.4 && dt <= 12 {
                derived = location.distance(from: prev) / dt
            }
        }
        prevMotionFix = location
        let reported = location.speed >= 0 ? location.speed : nil
        let speed: Double?
        if let reported, let derived { speed = max(reported, derived) }
        else { speed = reported ?? derived }
        guard let speed else { return travelMode }
        if travelMode == "drive" { return speed < 1.8 ? "walk" : "drive" }
        if travelMode == "walk" { return speed > 3.5 ? "drive" : "walk" }
        return speed >= 2.8 ? "drive" : "walk"
    }

    private func updateRemain(_ location: CLLocation, plan: NavPlan) {
        let steps = plan.steps
        guard steps.indices.contains(stepIndex) else {
            stepRemainM = nil
            return
        }
        let next = steps.indices.contains(stepIndex + 1) ? steps[stepIndex + 1] : steps[stepIndex]
        if abs(next.latitude) <= 90, abs(next.longitude) <= 180, !(next.latitude == 0 && next.longitude == 0) {
            stepRemainM = location.distance(from: CLLocation(latitude: next.latitude, longitude: next.longitude))
        } else {
            stepRemainM = steps[stepIndex].distanceM
        }
    }

    private func follow(_ location: CLLocation, plan: NavPlan) {
        noteSpeed(inferTravelMode(location))
        if campus {
            let campusPath = plan.insidePath.count >= 2 ? plan.insidePath : plan.path
            let arriveR = indoorArriveRadius(location)
            if distance(from: location, to: campusPath) > max(40, arriveR * 2) {
                offRouteStreak += 1
                if offRouteStreak >= 1 { Task { await reroute(reason: "walk") } }
            } else {
                offRouteStreak = 0
            }
            followIndoor(location, plan: plan)
            let indoor = plan.steps.filter { $0.phase == "indoor" }
            if indoor.isEmpty, !arrived {
                let dest = CLLocation(latitude: plan.destination.latitude, longitude: plan.destination.longitude)
                if location.distance(from: dest) <= arriveR {
                    markArrived(plan)
                }
            }
            return
        }

        advanceOutdoor(location, plan: plan)

        let walk = travelMode == "walk"
        let offLimit = max(walk ? 22.0 : 60.0, max(location.horizontalAccuracy, 15) * 1.35)
        if distance(from: location, to: plan.path) > offLimit {
            offRouteStreak += 1
            let speed = location.speed >= 0 ? location.speed : 0
            let need = walk || speed >= 6 ? 1 : 2
            if offRouteStreak >= need { Task { await reroute(reason: travelMode) } }
        } else {
            offRouteStreak = 0
        }

        let hasCampusPath = plan.insidePath.count >= 2 || plan.steps.contains { $0.phase == "indoor" }
        showCampusButton = hasCampusPath
        let nearest = nearestCampusPoint(location, plan: plan)
        let nearestM = nearest?.distance ?? .greatestFiniteMagnitude
        let withinTwoFeet = nearestM <= Self.campusSwitchM
        let handoff = isInsideHandoff(guideStep?.instruction)
        if !withinTwoFeet && nearestM > Self.campusSwitchClearM && !handoff {
            campusPrompt = false
            campusHandoff = false
            campusPromptDismissed = false
            return
        }
        guard !campusPromptDismissed, withinTwoFeet || handoff else {
            if !withinTwoFeet && !handoff {
                campusPrompt = false
                campusHandoff = false
            }
            return
        }
        campusPointName = nearest?.name ?? "mapped point"
        campusHandoff = handoff && !withinTwoFeet
        if !campusPrompt {
            campusPrompt = true
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        }
        if withinTwoFeet, !campusSpoken {
            campusSpoken = true
            speak("On campus navigation", force: true)
        }
    }

    private func advanceOutdoor(_ location: CLLocation, plan: NavPlan) {
        let outdoor = plan.steps.enumerated().filter { $0.element.phase != "indoor" }
        var moved = false
        while let upcoming = outdoor.first(where: { $0.offset > stepIndex }) {
            let handoff = isInsideHandoff(upcoming.element.instruction)
            let last = upcoming.offset == outdoor.last?.offset
            let gate = handoff
                ? max(walkArriveRadius(location), 15)
                : outdoorArriveRadius(location, step: upcoming.element, last: last)
            let point = CLLocation(latitude: upcoming.element.latitude, longitude: upcoming.element.longitude)
            let meters = location.distance(from: point)
            guard meters <= gate else { break }
            let arriveCue = upcoming.element.instruction.range(of: "arriv|you have arrived", options: [.regularExpression, .caseInsensitive]) != nil
            if arriveCue, !handoff, travelMode == "walk", meters > walkArriveRadius(location) { break }
            stepIndex = upcoming.offset
            moved = true
            if handoff { break }
        }
        if moved { speakCurrent(force: false) }
    }

    private func isInsideHandoff(_ instruction: String?) -> Bool {
        (instruction ?? "").range(of: "now continue inside|continue inside|building entrance", options: [.regularExpression, .caseInsensitive]) != nil
    }

    private func walkArriveRadius(_ location: CLLocation) -> CLLocationDistance {
        let acc = max(0, location.horizontalAccuracy)
        return max(3.2, min(4, 3.2 + min(acc, 12) * 0.05))
    }

    private func outdoorArriveRadius(_ location: CLLocation, step: NavStep, last: Bool) -> CLLocationDistance {
        if last, travelMode == "walk" { return walkArriveRadius(location) }
        if travelMode == "walk" || step.phase == "walk" {
            let acc = max(0, location.horizontalAccuracy)
            return max(8, min(12, 8 + acc * 0.25))
        }
        return 28
    }

    private func indoorArriveRadius(_ location: CLLocation) -> CLLocationDistance {
        let acc = location.horizontalAccuracy > 0 ? location.horizontalAccuracy : 15
        return max(12, min(35, acc * 1.2))
    }

    private static let campusSwitchM: CLLocationDistance = 0.61
    private static let campusSwitchClearM: CLLocationDistance = 1.22

    private func nearestCampusPoint(_ location: CLLocation, plan: NavPlan) -> (name: String, distance: CLLocationDistance)? {
        var best: (String, CLLocationDistance)?
        for point in plan.campusPoints {
            let distance = location.distance(from: CLLocation(latitude: point.latitude, longitude: point.longitude))
            if best == nil || distance < best!.1 {
                best = (point.name, distance)
            }
        }
        return best
    }

    func dismissCampusPrompt() {
        campusPrompt = false
        campusHandoff = false
        campusPromptDismissed = true
    }

    private func followIndoor(_ location: CLLocation, plan: NavPlan) {
        let indoor = plan.steps.enumerated().filter { $0.element.phase == "indoor" }
        guard !indoor.isEmpty else { return }
        let arriveR = indoorArriveRadius(location)
        var nextIndex = stepIndex
        for row in indoor where row.offset > stepIndex {
            let point = CLLocation(latitude: row.element.latitude, longitude: row.element.longitude)
            if location.distance(from: point) > arriveR { break }
            nextIndex = row.offset
        }
        if nextIndex != stepIndex {
            stepIndex = nextIndex
            speakCurrent(force: false)
        }
        guard let current = indoor.first(where: { $0.offset == stepIndex }) ?? indoor.first else { return }
        let here = CLLocation(latitude: current.element.latitude, longitude: current.element.longitude)
        let hereDist = location.distance(from: here)
        if hereDist <= arriveR {
            let key = current.element.stopId.isEmpty ? current.element.id : current.element.stopId
            if reachedStops.insert(key).inserted {
                let index = indoor.firstIndex { $0.offset == current.offset } ?? 0
                let access = token
                let session = plan.sessionId
                let visitor = visitorName
                Task { await KeirosClient.progress(token: access, sessionId: session, pointId: key, indoorIndex: index, visitor: visitor) }
            }
        }
        if current.offset == indoor.last?.offset, hereDist <= arriveR, !arrived {
            markArrived(plan)
        }
    }

    private func markArrived(_ plan: NavPlan) {
        arrived = true
        needsConfirm = false
        if let match = places.first(where: { $0.id == unitId }) { arrival = match }
        let label = plan.destinationName.trimmingCharacters(in: .whitespacesAndNewlines)
        let arrivedLine = label.isEmpty ? "You have arrived" : "You have arrived at \(label)"
        message = arrivedLine
        arrivedAt = Date()
        speak(VoiceGuide.spokenCue(instruction: arrivedLine, distanceMeters: nil), force: true)
        if tour != nil {
            advanceTour("arrive")
        }
    }

    private func reroute(reason: String, force: Bool = false) async {
        if rerouting {
            if force { pendingModeReroute = reason }
            return
        }
        guard let origin = userFix ?? locator.latest, let current = plan else {
            if force {
                routeUpdating = false
                message = "Turn on location so the route can update from where you are."
            }
            return
        }
        if !force, Date().timeIntervalSince(lastReroute) < 8 { return }
        if force { routeUpdating = true }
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
                self.previewing = false
                self.previewIndex = 0
                self.stepIndex = self.campus ? (next.steps.firstIndex { $0.phase == "indoor" } ?? 0) : 0
                self.stepRemainM = next.steps.first?.distanceM
                self.rerouting = false
                self.routeUpdating = false
                if self.message == "Finding the drive route…" || self.message == "Finding the walk route…" {
                    self.message = nil
                }
                self.speakCurrent(force: true)
            }
        } catch {
            await MainActor.run {
                self.rerouting = false
                self.routeUpdating = false
                self.message = error.localizedDescription
            }
        }
        if let pending = pendingModeReroute, pending != reason || force {
            pendingModeReroute = nil
            if pending != reason {
                await reroute(reason: pending, force: true)
            }
        } else {
            pendingModeReroute = nil
        }
    }

    private func speakCurrent(force: Bool) {
        guard let step = guideStep, !step.instruction.isEmpty else { return }
        // API_DEMO speaks once per step and uses that step's distanceM, not a live GPS remainder.
        if !force && step.id == spokenStepId { return }
        spokenStepId = step.id
        let cue = VoiceGuide.spokenCue(instruction: step.instruction, distanceMeters: step.distanceM)
        speak(cue, force: true)
    }

    private func speak(_ line: String, force: Bool) {
        guard voiceOn else { return }
        if !force && line == spokenStep { return }
        spokenStep = line
        voice.speak(line, force: force)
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
    var onHeading: ((Double) -> Void)?
    private(set) var latest: CLLocation?
    private var trip = false

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.distanceFilter = kCLDistanceFilterNone
        manager.headingFilter = 3
        manager.pausesLocationUpdatesAutomatically = false
        manager.activityType = .fitness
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
        requestPreciseLocation()
        manager.startUpdatingLocation()
        if CLLocationManager.headingAvailable() { manager.startUpdatingHeading() }
    }

    func setMode(_ mode: String) {
        manager.activityType = mode == "drive" ? .automotiveNavigation : .fitness
        manager.distanceFilter = kCLDistanceFilterNone
    }

    func startTrip() {
        trip = true
        manager.desiredAccuracy = kCLLocationAccuracyBestForNavigation
        manager.distanceFilter = kCLDistanceFilterNone
        manager.pausesLocationUpdatesAutomatically = false
        requestPreciseLocation()
        if authorization == .authorizedAlways {
            manager.allowsBackgroundLocationUpdates = true
            manager.showsBackgroundLocationIndicator = true
        }
        manager.startUpdatingLocation()
        if CLLocationManager.headingAvailable() { manager.startUpdatingHeading() }
    }

    func stopTrip() {
        trip = false
        manager.allowsBackgroundLocationUpdates = false
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.stopUpdatingHeading()
        manager.stopUpdatingLocation()
        if authorized { startWatch() }
    }

    private func requestPreciseLocation() {
        guard manager.accuracyAuthorization == .reducedAccuracy else { return }
        manager.requestTemporaryFullAccuracyAuthorization(withPurposeKey: "TripGuidance")
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        if authorized { manager.startUpdatingLocation() }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last, location.horizontalAccuracy >= 0 else { return }
        if !trip, location.horizontalAccuracy > 80 { return }
        latest = location
        onUpdate?(location)
    }

    func locationManager(_ manager: CLLocationManager, didUpdateHeading newHeading: CLHeading) {
        let heading = newHeading.trueHeading >= 0 ? newHeading.trueHeading : newHeading.magneticHeading
        guard heading >= 0 else { return }
        onHeading?(heading)
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}
}
