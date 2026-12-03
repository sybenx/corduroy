import Foundation
import UIKit

/// The rider's own details on the server: picture, name, color, and whether their photos and
/// videos show to people without the code. Each change goes up at once and comes back as the
/// server has it; problems come back as plain words (`Account.message`).
@MainActor
final class AccountService: ObservableObject {
    @Published private(set) var rider: Rider?
    @Published private(set) var palette: [PaletteColor] = []
    @Published private(set) var loadProblem: String?
    @Published private(set) var busy = false

    private let model: AppModel
    private let log: DebugLog
    private var riders: [Rider] = []
    /// The group's palette from the server (0.6.1), once loaded.
    private var serverPalette: [String]?

    /// Pictures go up at most this big on their longest side; the server crops and resizes anyway.
    static let pictureSide = 1024

    init(model: AppModel, log: DebugLog) {
        self.model = model
        self.log = log
    }

    var name: String { rider?.name ?? model.identity?.riderName ?? "" }
    var color: String { rider?.color ?? model.identity?.riderColor ?? "#888888" }
    var avatarURL: URL? { model.api()?.resolve(rider?.avatarUrl ?? model.identity?.avatarUrl) }

    /// Fetch the rider and the group (for taken colors). Before that, the phone's own copy shows.
    func load() async {
        guard let api = model.api() else { return }
        refreshPalette()
        do {
            let me = try await api.me()
            rider = me.rider
            riders = me.group.riders
            serverPalette = me.group.palette
            loadProblem = nil
            model.riderChanged(me.rider, group: me.group.name, palette: me.group.palette, groupCode: me.groupCode)
            refreshPalette()
        } catch {
            if (error as? APIClient.Failure)?.status == 401 { model.markUnauthorized() }
            loadProblem = Account.message(error, for: .name)
            log.add("you", "could not load: \(error)")
        }
    }

    /// Returns nil when it worked, else what went wrong in plain words.
    func rename(_ text: String) async -> String? {
        guard let name = Account.cleanName(text) else {
            return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Type a name first." : "That name is too long."
        }
        guard name != rider?.name else { return nil }
        return await update(RiderUpdate(name: name), field: .name, what: "name")
    }

    func setColor(_ c: String) async -> String? {
        guard c != color else { return nil }
        return await update(RiderUpdate(color: c), field: .color, what: "color")
    }

    func setMediaPublic(_ on: Bool) async -> String? {
        guard on != rider?.mediaPublic else { return nil }
        return await update(RiderUpdate(mediaPublic: on), field: .photos, what: on ? "photos shown to everyone" : "photos for the group only")
    }

    /// Any picture the photo picker gives (HEIC, PNG, ...), sent as an upright JPEG.
    func setPicture(imageData: Data) async -> String? {
        guard let api = model.api() else { return "This phone needs to join the group first." }
        guard let jpeg = PreviewMaker.jpeg(fromImageData: imageData, maxSide: AccountService.pictureSide, quality: 0.85) else {
            return "That picture can't be used. Pick another one."
        }
        busy = true
        defer { busy = false }
        do {
            let r = try await api.putAvatar(jpeg: jpeg)
            took(r)
            log.add("you", "new picture (\(jpeg.count / 1024) KB)")
            return nil
        } catch {
            log.add("you", "picture not saved: \(error)")
            return Account.message(error, for: .picture)
        }
    }

    func removePicture() async -> String? {
        guard let api = model.api() else { return "This phone needs to join the group first." }
        busy = true
        defer { busy = false }
        do {
            try await api.deleteAvatar()
            if var r = rider {
                r.avatarUrl = nil
                took(r)
            }
            log.add("you", "picture removed")
            return nil
        } catch {
            log.add("you", "picture not removed: \(error)")
            return Account.message(error, for: .picture)
        }
    }

    private func update(_ u: RiderUpdate, field: Account.Field, what: String) async -> String? {
        guard let api = model.api() else { return "This phone needs to join the group first." }
        busy = true
        defer { busy = false }
        do {
            let r = try await api.updateMe(u)
            took(r)
            log.add("you", "changed \(what)")
            return nil
        } catch {
            if (error as? APIClient.Failure)?.status == 401 { model.markUnauthorized() }
            if (error as? APIClient.Failure)?.status == 409 { await load() }  // someone just took it: show that
            log.add("you", "\(what) not changed: \(error)")
            return Account.message(error, for: field)
        }
    }

    private func took(_ r: Rider) {
        rider = r
        if let i = riders.firstIndex(where: { $0.id == r.id }) { riders[i] = r } else { riders.append(r) }
        model.riderChanged(r)
        refreshPalette()
    }

    private func refreshPalette() {
        guard let id = model.identity else { return }
        var everyone = riders
        if !everyone.contains(where: { $0.id == id.riderId }) {
            everyone.append(Rider(id: id.riderId, name: id.riderName, color: id.riderColor, avatarUrl: id.avatarUrl,
                                  mediaPublic: rider?.mediaPublic ?? true))
        }
        palette = Account.palette(server: serverPalette, saved: id.palette, riders: everyone, me: id.riderId)
    }

    #if DEBUG
    /// Simulator test hook: a made-up picture, sent like one from the photo picker.
    func setTestPicture() async {
        let size = CGSize(width: 600, height: 600)
        let image = UIGraphicsImageRenderer(size: size).image { ctx in
            UIColor(red: 0.12, green: 0.45, blue: 0.8, alpha: 1).setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            UIColor.white.setFill()
            ctx.cgContext.fillEllipse(in: CGRect(x: 150, y: 150, width: 300, height: 300))
        }
        if let data = image.pngData() {
            let problem = await setPicture(imageData: data)
            log.add("test", "test picture \(problem ?? "sent")")
        }
    }
    #endif
}
