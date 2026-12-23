import CoreLocation
import SwiftUI

struct VisitRootView: View {
    @StateObject private var store = VisitStore()

    var body: some View {
        ZStack {
            KeirosColor.navy.ignoresSafeArea()
            switch store.screen {
            case .profile: VisitorProfileScreen(store: store)
            case .home: PropertyHomeScreen(store: store)
            case .destination: DestinationScreen(store: store)
            case .navigating: TripScreen(store: store)
            case .summary: TourSummaryScreen(store: store)
            }
            if store.scanning {
                QrScanView(onCancel: { store.scanning = false }, onScanned: store.openScan)
            }
        }
        .preferredColorScheme(.dark)
    }
}

struct VisitorProfileScreen: View {
    @ObservedObject var store: VisitStore

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Keiros")
                .font(.headline)
                .foregroundStyle(KeirosColor.teal)
            Text("What should we call you?")
                .font(.largeTitle.bold())
                .foregroundStyle(.white)
            Text("We keep this on this iPhone, so you only enter it once.")
                .foregroundStyle(KeirosColor.secondary)
            field("Name", text: $store.name, content: .name, keyboard: .default)
            field("Phone, optional", text: $store.phone, content: .telephoneNumber, keyboard: .phonePad)
            if let message = store.message {
                Text(message).foregroundStyle(KeirosColor.danger).font(.subheadline)
            }
            PrimaryButton(label: "Continue", action: store.saveProfile)
            Spacer()
        }
        .padding(24)
    }

    private func field(_ title: String, text: Binding<String>, content: UITextContentType, keyboard: UIKeyboardType) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(KeirosColor.secondary)
            TextField(title, text: text)
                .textContentType(content)
                .keyboardType(keyboard)
                .textInputAutocapitalization(content == .name ? .words : .never)
                .padding(14)
                .background(Color.white.opacity(0.08))
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .foregroundStyle(.white)
        }
    }
}

struct PropertyHomeScreen: View {
    @ObservedObject var store: VisitStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Hello, \(store.visitorName)")
                            .font(.title2.bold())
                            .foregroundStyle(.white)
                        Button("Edit name", action: store.editProfile)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(KeirosColor.teal)
                    }
                    Spacer()
                }
                searchField
                if let nearby = store.nearby {
                    propertyCard(nearby, title: "You are at this property")
                }
                Button(action: store.useMyLocation) {
                    Text("Use my location")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(KeirosColor.teal)
                }
                .frame(minHeight: 44)
                if searching {
                    if store.results.isEmpty, let message = store.message, !store.searching {
                        Text(message)
                            .font(.subheadline)
                            .foregroundStyle(KeirosColor.secondary)
                    }
                    ForEach(store.results) { hit in propertyCard(hit, title: nil) }
                }
                PrimaryButton(label: "Scan QR", action: { store.scanning = true })
                if !searching, !store.recents.isEmpty {
                    section("Recent")
                    ForEach(store.recents) { hit in propertyCard(hit, title: nil) }
                }
                if !searching, let message = store.message {
                    Text(message).font(.subheadline).foregroundStyle(KeirosColor.secondary)
                }
                if store.busy { ProgressView().tint(.white) }
            }
            .padding(20)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private var searching: Bool {
        store.query.trimmingCharacters(in: .whitespacesAndNewlines).count >= 2
    }

    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(KeirosColor.secondary)
            TextField(
                "",
                text: Binding(get: { store.query }, set: store.setQuery),
                prompt: Text("Search Keiros").foregroundColor(KeirosColor.muted)
            )
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled(true)
            .submitLabel(.search)
            .foregroundStyle(.white)
            if store.searching {
                ProgressView()
                    .controlSize(.small)
                    .tint(.white)
            } else if !store.query.isEmpty {
                Button {
                    store.setQuery("")
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(KeirosColor.secondary)
                }
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 48)
        .background(Color.white.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }

    private func section(_ title: String) -> some View {
        Text(title).font(.headline).foregroundStyle(.white).padding(.top, 8)
    }

    private func propertyCard(_ hit: PropertyHit, title: String?) -> some View {
        Button { store.openHit(hit) } label: {
            VStack(alignment: .leading, spacing: 4) {
                if let title {
                    Text(title).font(.caption.weight(.bold)).foregroundStyle(KeirosColor.teal)
                }
                Text(hit.name.isEmpty ? "Property" : hit.name)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(.white)
                Text(hit.placeLine)
                    .font(.subheadline)
                    .foregroundStyle(KeirosColor.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(Color.white.opacity(0.06))
            .clipShape(RoundedRectangle(cornerRadius: 14))
        }
    }
}

struct DestinationScreen: View {
    @ObservedObject var store: VisitStore

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Button("Back") { store.screen = .home }
                    .foregroundStyle(KeirosColor.teal)
                Spacer()
            }
            Text(store.property?.name ?? "Destination")
                .font(.title2.bold())
                .foregroundStyle(.white)
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if store.buildings.count > 1 {
                        picker("Building", rows: store.buildings, selected: store.buildingId, action: store.selectBuilding)
                    }
                    if store.floorsForBuilding.count > 1 {
                        picker("Floor", rows: store.floorsForBuilding, selected: store.floorId, action: store.selectFloor)
                    }
                    Text("Where to").font(.headline).foregroundStyle(.white)
                    ForEach(store.unitsForFloor) { unit in
                        Button { store.selectUnit(unit.id) } label: {
                            HStack {
                                Text(unit.name).foregroundStyle(.white)
                                Spacer()
                                if store.unitId == unit.id {
                                    Image(systemName: "checkmark.circle.fill").foregroundStyle(KeirosColor.teal)
                                }
                            }
                            .padding(12)
                            .background(Color.white.opacity(store.unitId == unit.id ? 0.12 : 0.05))
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                        }
                    }
                    Picker("Mode", selection: Binding(get: { store.travelMode }, set: store.setMode)) {
                        Text("Walk").tag("walk")
                        Text("Drive").tag("drive")
                    }
                    .pickerStyle(.segmented)
                    if !store.propertyNote.isEmpty {
                        Text(store.propertyNote).font(.subheadline).foregroundStyle(KeirosColor.secondary)
                    }
                    if let message = store.message {
                        Text(message).font(.subheadline).foregroundStyle(KeirosColor.danger)
                    }
                }
            }
            PrimaryButton(label: store.busy ? "Finding the route…" : "Start", action: store.startTrip, enabled: !store.busy && !store.unitId.isEmpty)
            Button(store.busy ? "Planning the tour…" : "Tour this property") { store.startTour() }
                .font(.headline)
                .foregroundStyle(KeirosColor.teal)
                .frame(maxWidth: .infinity)
                .disabled(store.busy || store.units.isEmpty)
        }
        .padding(20)
    }

    private func picker(_ title: String, rows: [PlaceChoice], selected: String, action: @escaping (String) -> Void) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.headline).foregroundStyle(.white)
            ForEach(rows) { row in
                Button { action(row.id) } label: {
                    Text(row.name.isEmpty ? title : row.name)
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(Color.white.opacity(selected == row.id ? 0.14 : 0.05))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                }
            }
        }
    }
}

struct TripScreen: View {
    @ObservedObject var store: VisitStore

    var body: some View {
        ZStack {
            map
            if store.campusPrompt && !store.campus && !store.previewing {
                campusPrompt
                    .padding(.horizontal, 24)
            }
            VStack(spacing: 10) {
                Spacer()
                if store.showCampusButton && !store.campus && !store.campusPrompt && !store.previewing {
                    Button(action: store.enterCampus) {
                        Text("On Campus navigation")
                            .font(.headline)
                            .foregroundStyle(Color(red: 0.02, green: 0.16, blue: 0.16))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .background(KeirosColor.teal)
                            .clipShape(Capsule())
                    }
                }
                if store.campus && store.arrived && store.tour == nil { arrivalCard }
                card
            }
            .padding(16)
        }
        .ignoresSafeArea(edges: .top)
    }

    @ViewBuilder private var map: some View {
        if AppConfig.googleMapsAPIKey.isEmpty {
            Text("Add the Google Maps key for this iPhone app, then open the trip again.")
                .foregroundStyle(.white)
                .padding(24)
        } else if let plan = store.plan {
            GoogleRouteMap(
                path: plan.path,
                insidePath: plan.insidePath,
                start: plan.origin,
                destination: plan.destination,
                sessionId: plan.sessionId,
                userLatitude: store.userFix?.coordinate.latitude,
                userLongitude: store.userFix?.coordinate.longitude,
                userHeading: store.userHeading,
                userAccuracy: store.userAccuracy,
                userSpeed: store.userSpeed,
                travelMode: store.travelMode,
                previewing: store.previewing,
                previewIndex: store.previewIndex,
                previewLatitude: store.previewStep?.latitude,
                previewLongitude: store.previewStep?.longitude,
                previewNextLatitude: store.previewNextStep?.latitude,
                previewNextLongitude: store.previewNextStep?.longitude
            )
                .ignoresSafeArea()
        } else {
            ProgressView().tint(.white)
        }
    }

    private var indoorLayer: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(floorTitle)
                .font(.headline)
                .foregroundStyle(.white)
            Text(store.currentStep?.instruction ?? "Follow the mapped points.")
                .foregroundStyle(KeirosColor.secondary)
            if let planURL = floorPlanURL {
                AsyncImage(url: planURL) { image in
                    image.resizable().scaledToFit()
                } placeholder: {
                    Color.white.opacity(0.08)
                }
                .frame(maxWidth: .infinity)
                .frame(height: 140)
                .clipShape(RoundedRectangle(cornerRadius: 12))
            }
            CampusSketch(steps: floorSteps, marks: floorPoints, activeId: store.currentStep?.id, user: store.userFix)
                .frame(height: 180)
            if store.needsConfirm {
                Button("I am here") { store.choosingPlace = true }
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(KeirosColor.teal)
            }
            if let tour = store.tour {
                Text("\(tour.completed) done · \(tour.pending) left · \(tour.skipped) skipped")
                    .font(.subheadline)
                    .foregroundStyle(KeirosColor.secondary)
            }
            if store.arrived { arrivalCard }
            if store.choosingPlace { placeList }
            Spacer(minLength: 160)
        }
        .padding(16)
        .background(KeirosColor.navy.opacity(0.94))
    }

    private var floorTitle: String {
        let floor = store.currentStep?.floorLabel ?? store.floorMaps.first?.label ?? ""
        let building = store.arrival?.buildingName ?? store.floorMaps.first?.buildingName ?? ""
        let title = [building, floor].filter { !$0.isEmpty }.joined(separator: " · ")
        return title.isEmpty ? "Inside the building" : title
    }

    private var floorSteps: [NavStep] {
        let indoor = store.plan?.steps.filter { $0.phase == "indoor" } ?? []
        let floor = store.currentStep?.floorId ?? ""
        guard !floor.isEmpty else { return indoor }
        let same = indoor.filter { $0.floorId == floor }
        return same.isEmpty ? indoor : same
    }

    private var floorPoints: [PlaceChoice] {
        let floor = store.currentStep?.floorId ?? ""
        if let map = store.floorMaps.first(where: { $0.id == floor }) ?? (floor.isEmpty ? store.floorMaps.first : nil) {
            if !map.points.isEmpty { return map.points }
        }
        let label = store.currentStep?.floorLabel ?? ""
        let known = store.places.filter { place in
            (!floor.isEmpty && place.detail == floor) || (!label.isEmpty && place.floorLabel == label)
        }
        return known
    }

    private var floorPlanURL: URL? {
        let floor = store.currentStep?.floorId ?? ""
        let fromMap = store.floorMaps.first { $0.id == floor }?.floorPlanUrl ?? store.floorMaps.first?.floorPlanUrl ?? ""
        let fromPlace = floorPoints.first { !$0.floorPlanUrl.isEmpty }?.floorPlanUrl ?? ""
        let raw = fromMap.isEmpty ? fromPlace : fromMap
        guard let url = URL(string: raw), url.scheme == "https" else { return nil }
        return url
    }

    private var arrivalCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(store.arrival?.name ?? "Arrived")
                .font(.headline)
                .foregroundStyle(.white)
            if let place = store.arrival {
                if !place.details.isEmpty { Text(place.details).foregroundStyle(KeirosColor.secondary) }
                if !place.amenities.isEmpty { Text(place.amenities).foregroundStyle(KeirosColor.secondary) }
                if !place.instructions.isEmpty { Text(place.instructions).foregroundStyle(.white) }
                if let url = URL(string: place.floorPlanUrl), url.scheme == "https" {
                    AsyncImage(url: url) { image in
                        image.resizable().scaledToFit()
                    } placeholder: {
                        Color.white.opacity(0.08)
                    }
                    .frame(height: 100)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }
                if !place.available { Text("This place is not available right now.").foregroundStyle(KeirosColor.danger) }
                if let url = URL(string: place.photoUrl), !place.photoUrl.isEmpty {
                    AsyncImage(url: url) { image in
                        image.resizable().scaledToFill()
                    } placeholder: {
                        Color.white.opacity(0.08)
                    }
                    .frame(height: 120)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }
            }
            HStack {
                if store.tour == nil {
                    Button("Done") { store.endTrip(arrived: true) }.foregroundStyle(KeirosColor.teal)
                }
                Button("Another place") { store.choosingPlace = true }.foregroundStyle(.white)
            }
            .font(.subheadline.weight(.bold))
        }
    }

    private var placeList: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text(store.needsConfirm ? "Confirm where you are" : "Go to")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(.white)
                ForEach(store.places.filter { $0.available }) { place in
                    Button {
                        if store.needsConfirm && !store.arrived {
                            store.confirmHere(place.id)
                        } else {
                            store.goTo(placeId: place.id)
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(place.name).foregroundStyle(.white)
                            Text([place.buildingName, place.floorLabel].filter { !$0.isEmpty }.joined(separator: " · "))
                                .font(.caption)
                                .foregroundStyle(KeirosColor.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(Color.white.opacity(0.06))
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                }
            }
        }
        .frame(maxHeight: 180)
    }

    private var campusPrompt: some View {
        VStack(spacing: 10) {
            Text("Campus navigation")
                .font(.caption.weight(.bold))
                .foregroundStyle(KeirosColor.teal)
            Text("On Campus navigation")
                .font(.title3.bold())
                .foregroundStyle(.white)
            Text(store.campusHandoff
                 ? "Now continue inside navigation. Follow the campus route from here."
                 : "You are at \(store.campusPointName.isEmpty ? "a mapped point" : store.campusPointName). Follow the campus route from here.")
                .font(.subheadline)
                .foregroundStyle(KeirosColor.secondary)
                .multilineTextAlignment(.center)
            Button(action: store.enterCampus) {
                Text("On Campus navigation")
                    .font(.headline)
                    .foregroundStyle(Color(red: 0.02, green: 0.16, blue: 0.16))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(KeirosColor.teal)
                    .clipShape(Capsule())
            }
            Button("Not now", action: store.dismissCampusPrompt)
                .font(.subheadline.weight(.bold))
                .foregroundStyle(.white)
        }
        .padding(20)
        .frame(maxWidth: 420)
        .background(Color(red: 0.027, green: 0.067, blue: 0.118).opacity(0.94))
        .clipShape(RoundedRectangle(cornerRadius: 18))
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                modeChip("Drive", "drive")
                modeChip("Walk", "walk")
                Spacer()
                Button(store.previewing ? "Live" : "Preview") {
                    if store.previewing { store.endPreview() } else { store.startPreview() }
                }
                .font(.subheadline.weight(.bold))
                .foregroundStyle(KeirosColor.teal)
            }
            Text(store.guideStep?.instruction ?? "Starting the route")
                .font(.title3.bold())
                .foregroundStyle(.white)
            if store.previewing, !store.previewSteps.isEmpty {
                Text("Step \(store.previewIndex + 1) of \(store.previewSteps.count)  ·  \(DemoJourney.formatDistanceM(store.guideStep?.distanceM ?? 0))")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KeirosColor.secondary)
            }
            if let tour = store.tour {
                Text(tourProgress(tour))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(KeirosColor.teal)
            }
            if let message = store.message {
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(store.arrived || store.routeUpdating ? KeirosColor.secondary : KeirosColor.danger)
            }
            if store.tourNeedsRetry {
                Button("Continue tour") { store.continueTour() }
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(KeirosColor.teal)
            }
            Text(tripMetaLine)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(KeirosColor.text)
            if let weather = store.plan?.weather, !weather.isEmpty {
                Text("Weather \(weatherLine(weather))")
                    .font(.subheadline)
                    .foregroundStyle(KeirosColor.secondary)
            }
            HStack {
                if store.previewing {
                    Button("Previous") { store.previewMove(-1) }
                        .foregroundStyle(store.previewIndex <= 0 ? KeirosColor.secondary : KeirosColor.teal)
                        .disabled(store.previewIndex <= 0)
                    Button("Next") { store.previewMove(1) }
                        .foregroundStyle(store.previewIndex >= store.previewSteps.count - 1 ? KeirosColor.secondary : KeirosColor.teal)
                        .disabled(store.previewIndex >= store.previewSteps.count - 1)
                } else {
                    Button(store.voiceOn ? "Mute" : "Voice on", action: store.toggleVoice)
                        .foregroundStyle(KeirosColor.teal)
                }
                if store.campus, store.tour == nil, !store.previewing {
                    Button("Change place") { store.choosingPlace = true }
                        .foregroundStyle(.white)
                }
                Spacer()
                Button("End") { store.endTrip(arrived: false) }
                    .foregroundStyle(KeirosColor.danger)
            }
            .font(.subheadline.weight(.bold))
        }
        .padding(16)
        .background(.ultraThinMaterial)
        .clipShape(RoundedRectangle(cornerRadius: 18))
    }

    private func tourProgress(_ tour: GuidedTour) -> String {
        let total = max(tour.stops.count, 1)
        let current = min(tour.completed + 1, total)
        let name = tour.stops.first { $0.status == "pending" }?.name ?? ""
        if name.isEmpty { return "Stop \(current) of \(total)" }
        return "Stop \(current) of \(total) · \(name)"
    }

    private var trafficLevel: String {
        let level = store.plan?.traffic.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if level.isEmpty || level == "Pedestrian" { return "" }
        return level
    }

    private var tripMetaLine: String {
        var parts: [String] = []
        if !distanceText.isEmpty { parts.append("Distance \(distanceText)") }
        if !etaText.isEmpty { parts.append("Time \(etaText)") }
        if !trafficLevel.isEmpty { parts.append("Traffic \(trafficLevel)") }
        return parts.joined(separator: "  ·  ")
    }

    private var distanceText: String {
        if store.previewing, let step = store.guideStep {
            return DemoJourney.formatDistanceM(step.distanceM)
        }
        if let remain = store.stepRemainM {
            return DemoJourney.formatDistanceM(remain)
        }
        guard let step = store.guideStep else { return "" }
        return DemoJourney.formatDistanceM(step.distanceM)
    }

    private func modeChip(_ title: String, _ mode: String) -> some View {
        let selected = store.travelMode == mode
        return Button(title) { store.setMode(mode) }
            .font(.subheadline.weight(.bold))
            .foregroundStyle(selected ? Color(red: 0.02, green: 0.16, blue: 0.16) : .white)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(selected ? KeirosColor.teal : Color.white.opacity(0.12))
            .clipShape(Capsule())
    }

    private var etaText: String {
        guard let minutes = store.plan?.durationMinutes, minutes > 0 else { return "" }
        return "\(max(1, Int(minutes.rounded()))) min"
    }

    private func weatherLine(_ summary: String) -> String {
        if let temp = store.plan?.temperatureF {
            return "\(summary) · \(Int(temp.rounded()))°F"
        }
        return summary
    }
}

struct TourSummaryScreen: View {
    @ObservedObject var store: VisitStore

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Tour completed")
                .font(.title2.bold())
                .foregroundStyle(.white)
            if let tour = store.tour {
                Text("\(tour.completed) visited · \(tour.skipped) skipped")
                    .foregroundStyle(KeirosColor.secondary)
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(tour.stops) { stop in
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(stop.name).foregroundStyle(.white)
                                    Text(stop.status).font(.caption).foregroundStyle(KeirosColor.secondary)
                                }
                                Spacer()
                                if stop.dwellSec > 0 {
                                    Text("\(max(1, stop.dwellSec / 60)) min")
                                        .foregroundStyle(KeirosColor.secondary)
                                }
                                if stop.status != "pending" {
                                    Button("Revisit") { store.revisit(stop.id) }
                                        .font(.caption.weight(.bold))
                                        .foregroundStyle(KeirosColor.teal)
                                }
                            }
                            .padding(12)
                            .background(Color.white.opacity(0.05))
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                        }
                    }
                }
            }
            PrimaryButton(label: "Done", action: store.closeSummary, enabled: true)
        }
        .padding(20)
    }
}

struct CampusSketch: View {
    var steps: [NavStep]
    var marks: [PlaceChoice] = []
    var activeId: String?
    var user: CLLocation?

    var body: some View {
        Canvas { context, size in
            guard let first = steps.first else { return }
            let points = steps.map { step in
                Geo.slabPoint(
                    latitude: step.latitude,
                    longitude: step.longitude,
                    anchorLat: first.latitude,
                    anchorLng: first.longitude,
                    width: size.width,
                    depth: size.height,
                    metersPerUnit: 8
                )
            }
            var path = Path()
            if let start = points.first {
                path.move(to: start)
                points.dropFirst().forEach { path.addLine(to: $0) }
            }
            context.stroke(path, with: .color(KeirosColor.blue), lineWidth: 4)
            for mark in marks {
                let point = Geo.slabPoint(
                    latitude: mark.latitude,
                    longitude: mark.longitude,
                    anchorLat: first.latitude,
                    anchorLng: first.longitude,
                    width: size.width,
                    depth: size.height,
                    metersPerUnit: 8
                )
                let rect = CGRect(x: point.x - 3, y: point.y - 3, width: 6, height: 6)
                context.fill(Path(ellipseIn: rect), with: .color(.white.opacity(0.35)))
            }
            for (step, point) in zip(steps, points) {
                let hot = step.id == activeId
                let rect = CGRect(x: point.x - 7, y: point.y - 7, width: 14, height: 14)
                context.fill(Path(ellipseIn: rect), with: .color(hot ? KeirosColor.teal : .white))
            }
            if let user, let dot = userPoint(user, anchor: first, size: size) {
                let rect = CGRect(x: dot.x - 8, y: dot.y - 8, width: 16, height: 16)
                context.fill(Path(ellipseIn: rect), with: .color(KeirosColor.blue))
            }
        }
        .background(Color.white.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private func userPoint(_ location: CLLocation, anchor: NavStep, size: CGSize) -> CGPoint? {
        Geo.slabPoint(
            latitude: location.coordinate.latitude,
            longitude: location.coordinate.longitude,
            anchorLat: anchor.latitude,
            anchorLng: anchor.longitude,
            width: size.width,
            depth: size.height,
            metersPerUnit: 8
        )
    }
}
