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
                TextField("Search name or address", text: Binding(get: { store.query }, set: store.setQuery))
                    .textInputAutocapitalization(.words)
                    .padding(14)
                    .background(Color.white.opacity(0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .foregroundStyle(.white)
                if let nearby = store.nearby {
                    propertyCard(nearby, title: "You are at this property")
                }
                Button(action: store.useMyLocation) {
                    Text("Use my location")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(KeirosColor.teal)
                }
                .frame(minHeight: 44)
                PrimaryButton(label: "Scan QR", action: { store.scanning = true })
                if !store.results.isEmpty {
                    section("Results")
                    ForEach(store.results) { hit in propertyCard(hit, title: nil) }
                }
                if !store.recents.isEmpty {
                    section("Recent")
                    ForEach(store.recents) { hit in propertyCard(hit, title: nil) }
                }
                if let message = store.message {
                    Text(message).font(.subheadline).foregroundStyle(KeirosColor.secondary)
                }
                if store.busy { ProgressView().tint(.white) }
            }
            .padding(20)
        }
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
                    if let message = store.message {
                        Text(message).font(.subheadline).foregroundStyle(KeirosColor.danger)
                    }
                }
            }
            PrimaryButton(label: store.busy ? "Finding the route…" : "Start", action: store.startTrip, enabled: !store.busy && !store.unitId.isEmpty)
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
        ZStack(alignment: .bottom) {
            map
            if store.campus { indoorLayer }
            VStack(spacing: 10) {
                if store.showCampusButton && !store.campus {
                    Button(action: store.enterCampus) {
                        Text("Continue on campus")
                            .font(.headline)
                            .foregroundStyle(Color(red: 0.02, green: 0.16, blue: 0.16))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .background(KeirosColor.teal)
                            .clipShape(Capsule())
                    }
                }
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
            GoogleRouteMap(path: plan.path, destination: plan.destination, sessionId: plan.sessionId)
                .ignoresSafeArea()
        } else {
            ProgressView().tint(.white)
        }
    }

    private var indoorLayer: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Inside the building")
                .font(.headline)
                .foregroundStyle(.white)
            Text(store.currentStep?.instruction ?? "Follow the mapped points.")
                .foregroundStyle(KeirosColor.secondary)
            if let plan = store.plan {
                CampusSketch(steps: plan.steps.filter { $0.phase == "indoor" }, activeId: store.currentStep?.id, user: store.userFix)
                    .frame(height: 220)
            }
            Spacer()
        }
        .padding(16)
        .background(KeirosColor.navy.opacity(0.94))
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(store.currentStep?.instruction ?? "Starting the route")
                .font(.title3.bold())
                .foregroundStyle(.white)
            HStack {
                meta(distanceText)
                meta(etaText)
                meta(store.plan?.traffic ?? "")
            }
            if let weather = store.plan?.weather, !weather.isEmpty {
                Text(weatherLine(weather)).font(.subheadline).foregroundStyle(KeirosColor.secondary)
            }
            HStack {
                Button(store.voiceOn ? "Mute" : "Voice on", action: store.toggleVoice)
                    .foregroundStyle(KeirosColor.teal)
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

    private var distanceText: String {
        guard let miles = store.plan?.distanceMiles, miles > 0 else { return "" }
        return miles >= 0.2 ? String(format: "%.1f mi", miles) : "\(Int((miles * 5280).rounded())) ft"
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

    private func meta(_ text: String) -> some View {
        Text(text)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(KeirosColor.text)
    }
}

struct CampusSketch: View {
    var steps: [NavStep]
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
