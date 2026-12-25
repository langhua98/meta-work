import AVKit
import SwiftUI
import UIKit

// 移动侦测（被控端是安卓 0.8+）：开关、灵敏度、只看哪块区域、录多久、Telegram 提醒、备份；看录好的事件、回放、存相册。
// 侦测在安卓手机上跑，录像先存在那台手机上，再慢慢备份到云盘；这边只是发指令（即时信箱）、看结果。
// 声音监听（安卓 0.41+）：平时只听不录，有声音才录一段（只有声音，.wav），和录像放在同一个列表里。设置在移动侦测的设置下面。

struct MonitorEvent: Identifiable {
    let name: String
    let at: Date
    let dur: Int        // 毫秒
    let motions: Int
    let video: Bool
    let uploaded: String
    let size: Int
    let labels: String  // 认出来在动的是什么（「人×2、猫」），安卓 0.12+，认不出来是空
    let sound: Bool     // 声音监听录的一段（只有声音，.wav），安卓 0.41+
    let thumb: UIImage?
    /// 这段动静在全天录像里的位置（电脑上的监控桥接）。有它时动静片段可以不单独传，看的时候从全天录像里截出来。
    /// 跨两段全天录像时有两项，按时间顺序。
    var parts: [ClipPart] = []
    /// 有没有能放的文件（视频或者录音）
    var hasMedia: Bool { video || sound }
    var id: String { name }
}

/// 全天录像里的一段：云盘路径、从第几秒到第几秒。
struct ClipPart {
    let path: String
    let from: Double
    let to: Double
}

@MainActor
final class RemoteMonitor: ObservableObject {
    @Published var on = false
    @Published var sensitivity = 50.0
    @Published var regions: [CGRect] = []     // 转正后的画面上，0…1
    @Published var pre = 5
    @Published var post = 15
    @Published var notify = true
    @Published var people = false             // 只在认出人时提醒（安卓 0.12+）
    @Published var cooldown = 5
    @Published var audio = true
    @Published var upload = true
    @Published var lens = "back"
    @Published var width = 640
    @Published var eco = true                 // 省电侦测（安卓 0.14+）
    @Published var engine = "kotlin"          // 侦测引擎（安卓 0.29+）：kotlin 基准 / native C++ 超低功耗 / ab 两个对比
    // 声音监听（安卓 0.41+）：和移动侦测各开各的
    @Published var sound = false
    @Published var soundSens = 50.0
    @Published var soundPre = 3
    @Published var soundPost = 10
    @Published var soundNotify = false

    @Published private(set) var loaded = false
    @Published private(set) var inflight = 0   // 几条指令在等回执（可以同时好几条）
    var busy: Bool { inflight > 0 }
    @Published private(set) var note = ""
    @Published private(set) var opening = ""   // 正在打开的那一段（列表里那一行转圈、下面显示进度）
    @Published private(set) var statusLine = ""
    @Published private(set) var telegram = ""
    @Published private(set) var backup = ""
    @Published private(set) var objects = ""   // 对方能认东西时是模型名（FastestDet），不能是空
    @Published private(set) var engineLine = "" // 侦测引擎的实测（安卓 0.29+）
    @Published private(set) var hasEngine = false // 对方认得 engine 字段（0.29 以上）
    @Published private(set) var hasSound = false  // 对方有声音监听（0.41 以上）
    @Published private(set) var soundLine = ""    // 声音监听现在的状态（在不在听、音量、底噪）
    @Published private(set) var events: [MonitorEvent] = []
    @Published private(set) var moreEvents = false

    private(set) var target = ""

    func use(_ t: String) { if t != target { target = t; loaded = false; events = [] } }

    /// 发一条指令，等回执（即时信箱）。
    func call(_ action: String, _ extra: [String: Any] = [:], wait: Int = 30) async -> [String: Any]? {
        let s = Store.shared
        let dev = target.trimmingCharacters(in: .whitespaces)
        guard !dev.isEmpty else { note = "先填要控制的设备名"; return nil }
        guard !s.cloudToken.isEmpty else { note = "先在设置里填小橘云盘令牌"; return nil }
        let cf = CloudFiles(base: s.cloudURL.isEmpty ? Store.defaultCloudURL : s.cloudURL,
                            readToken: s.cloudToken, writeToken: s.cloudToken)
        let f = DateFormatter(); f.dateFormat = "yyyyMMdd-HHmmss-"
        let id = f.string(from: Date()) + String(UUID().uuidString.prefix(6))
        var cmd = extra
        cmd["id"] = id; cmd["do"] = action
        cmd["pair"] = s.remotePair.isEmpty ? "0" : s.remotePair  // 空着就发默认口令 0（法莉娅 0.20 默认口令是 0）
        do {
            try await cf.relaySend(RemoteBox.inbox(dev), cmd)
            await RemoteBackup.refreshOnce(dev, cf)
        } catch {
            // 云盘连不上：改走备用通道（ntfy.sh，加密，见 RemoteBackup）
            guard let info = RemoteBackup.info(dev) else { note = "发送失败：\(error.localizedDescription)"; return nil }
            let sent = Date()
            do { try await RemoteBackup.send(info, cmd) } catch {
                note = "发送失败：云盘和备用通道都连不上"; return nil
            }
            note = "云盘连不上，走的备用通道"
            if let r = await RemoteBackup.wait(info, id: id, since: sent,
                                               deadline: Date().addingTimeInterval(TimeInterval(wait) + RemoteBackup.extraWait)) { return r }
            note = "备用通道等不到回执：确认对方开着待命、是安卓 0.31 以上"
            return nil
        }
        let deadline = Date().addingTimeInterval(TimeInterval(wait))
        while Date() < deadline {
            let left = max(1, min(25, Int(deadline.timeIntervalSinceNow)))
            if let r = (try? await cf.relayWait(RemoteBox.receipt(dev, id), seconds: left))?.first { return r }
            try? await Task.sleep(nanoseconds: 300_000_000)
        }
        note = "等不到回执：确认对方开着待命、是安卓 0.8 以上"
        return nil
    }

    func refresh() async {
        inflight += 1; defer { inflight -= 1 }
        guard let r = await call("monitor_status") else { return }
        take(r)
        loaded = true
    }

    /// 打开 / 关闭 / 改设置：把这边的设置全发过去。
    func save(turnOn: Bool? = nil, soundOn: Bool? = nil) async {
        inflight += 1; defer { inflight -= 1 }
        var cmd: [String: Any] = [
            "sensitivity": Int(sensitivity), "pre": pre, "post": post, "notify": notify, "people": people, "cooldown": cooldown,
            "audio": audio, "upload": upload, "lens": lens, "width": width, "eco": eco, "engine": engine,
            "regions": regions.map { [$0.minX, $0.minY, $0.width, $0.height] },
        ]
        cmd["on"] = turnOn ?? on
        // 声音监听的设置一起发（老版本的安卓不认这几个字段，会当没看见）
        cmd["sound"] = soundOn ?? sound
        cmd["sound_sens"] = Int(soundSens); cmd["sound_pre"] = soundPre; cmd["sound_post"] = soundPost
        cmd["sound_notify"] = soundNotify
        guard let r = await call("monitor", cmd) else { return }
        take(r)
    }

    private func take(_ r: [String: Any]) {
        note = (r["text"] as? String) ?? ""
        if (r["ok"] as? Bool) == false { return }
        guard let st = r["status"] as? [String: Any] else { return }
        if let m = st["monitor"] as? [String: Any] {
            on = (m["on"] as? Bool) ?? false
            sensitivity = Double((m["sensitivity"] as? Int) ?? 50)
            pre = (m["pre"] as? Int) ?? 5
            post = (m["post"] as? Int) ?? 15
            notify = (m["notify"] as? Bool) ?? true
            people = (m["people"] as? Bool) ?? false
            cooldown = (m["cooldown"] as? Int) ?? 5
            audio = (m["audio"] as? Bool) ?? true
            upload = (m["upload"] as? Bool) ?? true
            lens = (m["lens"] as? String) ?? "back"
            width = (m["width"] as? Int) ?? 640
            eco = (m["eco"] as? Bool) ?? true
            hasEngine = m["engine"] != nil
            hasSound = m["sound"] != nil
            sound = (m["sound"] as? Bool) ?? false
            soundSens = Double((m["sound_sens"] as? Int) ?? 50)
            soundPre = (m["sound_pre"] as? Int) ?? 3
            soundPost = (m["sound_post"] as? Int) ?? 10
            soundNotify = (m["sound_notify"] as? Bool) ?? false
            engine = (m["engine"] as? String) ?? "kotlin"
            regions = ((m["regions"] as? [[Double]]) ?? []).compactMap { a in
                a.count == 4 ? CGRect(x: a[0], y: a[1], width: a[2], height: a[3]) : nil
            }
        }
        var parts: [String] = []
        switch (st["stage"] as? String) ?? "" {
        case "watch": parts.append("省电守望中")
        case "record": parts.append((st["recording"] as? Bool) == true ? "正在录" : "开着编码器（不省电）")
        default: if (st["recording"] as? Bool) == true { parts.append("正在录") }
        }
        if let ma = st["current_ma"] as? Int, ma > 0 { parts.append("电流约 \(ma) mA") }
        parts.append("今天 \((st["today"] as? Int) ?? 0) 段")
        parts.append("手机上共 \((st["events"] as? Int) ?? 0) 段（\((st["storage_mb"] as? Int) ?? 0) MB，还剩 \((st["free_mb"] as? Int) ?? 0) MB）")
        if let p = st["pending"] as? Int, p > 0 { parts.append("\(p) 段等着备份") }
        if on, let sc = st["score"] as? Double { parts.append(String(format: "画面变化 %.1f%%", sc * 100)) }
        statusLine = parts.joined(separator: " · ")
        telegram = (st["telegram"] as? String) ?? ""
        backup = (st["backup"] as? String) ?? ""
        objects = (st["objects"] as? String) ?? ""
        engineLine = Self.engineText(st["engine"] as? [String: Any])
        soundLine = Self.soundText(st["sound"] as? [String: Any])
        if let n = st["codec_note"] as? String, !n.isEmpty { note += "\n\(n)" }
    }

    /// 声音监听现在怎么样：在不在听、正在录没有、音量和底噪（分贝，比底噪高出门槛才算有声音）。
    static func soundText(_ s: [String: Any]?) -> String {
        guard let s = s, (s["on"] as? Bool) == true else { return "" }
        guard (s["listening"] as? Bool) == true else { return "麦克风还没开（被别的占着，或者没有麦克风权限）" }
        var p: [String] = [(s["recording"] as? Bool) == true ? "正在录" : "正在听"]
        if let l = s["level"] as? Int, let f = s["floor"] as? Int {
            p.append("现在音量 \(l)、底噪 \(f)")
            if let m = s["margin"] as? Int { p.append("比底噪高 \(m) 才录") }
        }
        return p.joined(separator: " · ")
    }

    /// 侦测引擎的实测写成一句话：报了几次、过滤掉几次、待命时相机实际帧率、App 的 CPU、掉电速度、对比结果。
    static func engineText(_ e: [String: Any]?) -> String {
        guard let e = e, let name = e["engine"] as? String else { return "" }
        var p: [String] = [name == "native" ? "C++ 引擎" : name == "ab" ? "C++ 和 Kotlin 对比" : "Kotlin 引擎"]
        if let m = e["since_min"] as? Int { p.append("开了 \(m) 分钟") }
        if let n = e["events"] as? Int { p.append("报了 \(n) 次") }
        if let f = e["filtered"] as? Int, f > 0 { p.append("过滤掉 \(f) 次") }
        if let s = e["standby_sensor_fps"] as? Double, let l = e["standby_looks_per_s"] as? Double {
            p.append(String(format: "待命时相机每秒出 %.1f 帧、看 %.1f 帧", s, l))
        }
        if let c = e["app_cpu_pct"] as? Double { p.append(String(format: "App CPU %.1f%%", c)) }
        if let b = e["battery_pct_per_h"] as? Double { p.append(String(format: "每小时掉电 %.1f%%", b)) }
        if let ab = e["ab"] as? [String: Any] {
            p.append("两个都发现 \((ab["both"] as? Int) ?? 0) 次、只有 C++ \((ab["native_only"] as? Int) ?? 0) 次、只有 Kotlin \((ab["kotlin_only"] as? Int) ?? 0) 次")
        }
        if let note = e["note"] as? String, !note.isEmpty { p.append(note) }
        return p.joined(separator: " · ")
    }

    func loadEvents(more: Bool = false) async {
        inflight += 1; defer { inflight -= 1 }
        var extra: [String: Any] = ["limit": 30]
        if more, let last = events.last { extra["before"] = last.name }
        guard let r = await call("events", extra), let list = r["events"] as? [[String: Any]] else { return }
        let got = list.map { o -> MonitorEvent in
            let thumb = (o["thumb"] as? String).flatMap { Data(base64Encoded: $0) }.flatMap { UIImage(data: $0) }
            let at = Date(timeIntervalSince1970: ((o["at"] as? NSNumber)?.doubleValue ?? 0) / 1000)
            let parts = ((o["parts"] as? [[String: Any]]) ?? []).compactMap { p -> ClipPart? in
                guard let path = p["path"] as? String, !path.isEmpty,
                      let from = (p["from"] as? NSNumber)?.doubleValue, let to = (p["to"] as? NSNumber)?.doubleValue,
                      to > from else { return nil }
                return ClipPart(path: path, from: from, to: to)
            }
            return MonitorEvent(name: (o["name"] as? String) ?? "", at: at, dur: (o["dur"] as? Int) ?? 0,
                                motions: (o["motions"] as? Int) ?? 1, video: (o["video"] as? Bool) ?? false,
                                uploaded: (o["uploaded"] as? String) ?? "", size: (o["size"] as? Int) ?? 0,
                                labels: (o["labels"] as? String) ?? "", sound: (o["sound"] as? Bool) ?? false, thumb: thumb,
                                parts: parts)
        }
        events = more ? events + got : got
        moreEvents = got.count >= 30
        if !more { note = "" }
    }

    /// 点开一段：备份过的视频有中转就直接返回中转地址（边下边放，不用等整段下完），
    /// 别的照旧下到本机（fetch）。返回 nil 表示打不开，原因在 note。
    func open(_ e: MonitorEvent) async -> URL? {
        opening = e.name; defer { opening = "" }
        if !e.parts.isEmpty {
            if FileManager.default.fileExists(atPath: localURL(e).path) { return localURL(e) }
            if let cut = await cutFromAllDay(e) { return cut }
            // 全天录像还没传完（或者中转不在）：照旧走单独传的动静片段，或者问对方要（对方从本机的全天录像里截）
        }
        if e.video, !e.sound, !e.uploaded.isEmpty, !FileManager.default.fileExists(atPath: localURL(e).path) {
            note = "问云盘要中转地址…"
            let s = Store.shared
            let cf = CloudFiles(base: s.cloudURL.isEmpty ? Store.defaultCloudURL : s.cloudURL,
                                readToken: s.cloudToken, writeToken: s.cloudToken)
            if let st = try? await cf.streamURL(e.uploaded) { note = ""; return st }
        }
        return await fetch(e, viaRelay: false, preferStream: true)
    }

    /// 从云盘上的全天录像里截出这段动静：经中转只取用到的那一段（不用整段 10 分钟都下），原样拷贝不重新压缩，
    /// 存成本机文件，之后放、存相册、分享都和单独传的动静片段一样。全天录像还没传上去、中转不在时返回 nil。
    func cutFromAllDay(_ e: MonitorEvent) async -> URL? {
        let s = Store.shared
        let cf = CloudFiles(base: s.cloudURL.isEmpty ? Store.defaultCloudURL : s.cloudURL,
                            readToken: s.cloudToken, writeToken: s.cloudToken)
        note = "从全天录像里截这一段…"
        var urls: [URL] = []
        for p in e.parts {
            guard let u = try? await cf.streamURL(p.path) else { note = ""; return nil }
            urls.append(u)
        }
        let comp = AVMutableComposition()
        do {
            for (p, u) in zip(e.parts, urls) {
                let asset = AVURLAsset(url: u)
                let total = try await asset.load(.duration).seconds
                let end = min(p.to, total)
                guard end > p.from else { continue }
                let range = CMTimeRange(start: CMTime(seconds: p.from, preferredTimescale: 600),
                                        end: CMTime(seconds: end, preferredTimescale: 600))
                try await comp.insertTimeRange(range, of: asset, at: comp.duration)
            }
        } catch {
            note = ""
            return nil
        }
        guard comp.duration.seconds > 0,
              let ex = AVAssetExportSession(asset: comp, presetName: AVAssetExportPresetPassthrough) else { note = ""; return nil }
        let local = localURL(e)
        let tmp = local.deletingLastPathComponent().appendingPathComponent(UUID().uuidString + ".mov")
        ex.outputURL = tmp
        ex.outputFileType = .mov
        await ex.export()
        guard ex.status == .completed else { try? FileManager.default.removeItem(at: tmp); note = ""; return nil }
        try? FileManager.default.removeItem(at: local)
        guard (try? FileManager.default.moveItem(at: tmp, to: local)) != nil else { note = ""; return nil }
        note = ""
        return local
    }

    func localURL(_ e: MonitorEvent) -> URL {
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("monitor")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("\(target)-\(e.name).\(e.sound ? "wav" : e.video ? "mov" : "jpg")")
    }

    /// 取一段视频（或者录音），存成本机的临时文件（取过的不再取）。都没有时返回截图文件。
    /// viaRelay：备份过的视频先试从中转整段下（中转放不了时用 false，直接走云盘）。
    /// preferStream：对方手机刚传到云盘的视频，有中转就返回中转地址（边下边放），不再从家里电脑整段下。
    func fetch(_ e: MonitorEvent, viaRelay: Bool = true, preferStream: Bool = false) async -> URL? {
        let local = localURL(e)
        let what = e.sound ? "录音" : "视频"
        if FileManager.default.fileExists(atPath: local.path) { return local }
        inflight += 1; defer { inflight -= 1 }
        let s = Store.shared
        let cf = CloudFiles(base: s.cloudURL.isEmpty ? Store.defaultCloudURL : s.cloudURL,
                            readToken: s.cloudToken, writeToken: s.cloudToken)
        // 已经备份到云盘的：直接从云盘下，不用先问对方手机（对方离线、改了设备名、相机卡住时也能看）
        if e.hasMedia, !e.uploaded.isEmpty {
            // 视频先试中转：家里电脑只告诉它视频在 Telegram 哪几条消息里，视频本身从机房直接下，不受家里网速拖累
            if viaRelay, e.video, !e.sound, let st = try? await cf.streamURL(e.uploaded) {
                note = "从中转下载…"
                if await CloudFiles.downloadStream(st, to: local) { note = ""; return local }
            }
            note = "从云盘下载…"
            do {
                if let d = try await cf.readData(e.uploaded), (try? d.write(to: local)) != nil { note = ""; return local }
                note = "云盘上没找到这段，问对方手机要…"
            } catch {
                note = "云盘下载失败（\(error.localizedDescription)），问对方手机要…"
            }
        } else {
            note = e.size > (5 << 20) ? "\(what)比较大，对方先传到云盘再给你，要等一会儿…" : "取\(what)…"
        }
        guard let r = await call("event_get", ["name": e.name], wait: 180) else { return nil }
        guard (r["ok"] as? Bool) != false else { note = (r["text"] as? String) ?? "取不到"; return nil }
        var data: Data?
        for entry in (r["files"] as? [Any]) ?? [] where data == nil {
            if let o = entry as? [String: Any], let b64 = o["data"] as? String { data = Data(base64Encoded: b64) }
            else if let p = entry as? String {
                if preferStream, e.video, !e.sound {
                    note = "对方传好了，问云盘要中转地址…"
                    if let st = try? await cf.streamURL(p) { note = ""; return st }
                }
                note = "从云盘下载…"
                do { data = try await cf.readData(p) } catch { note = "云盘下载失败：\(error.localizedDescription)"; return nil }
                if data == nil { note = "云盘上没找到 \(p)"; return nil }
            }
        }
        guard let data else { note = "对方回执里没有\(what)"; return nil }
        guard (try? data.write(to: local)) != nil else { note = "存不下（手机空间满了？）"; return nil }
        note = ""
        return local
    }

    func delete(_ e: MonitorEvent) async {
        guard let r = await call("event_delete", ["name": e.name]) else { return }
        note = (r["text"] as? String) ?? ""
        if (r["ok"] as? Bool) == true { events.removeAll { $0.name == e.name } }
    }

    /// 让对方拍一张（相机开着时从画面截），框选区域用。
    func snapshot() async -> UIImage? {
        inflight += 1; defer { inflight -= 1 }
        guard let r = await call("photo", ["lens": lens], wait: 40) else { return nil }
        for entry in (r["files"] as? [Any]) ?? [] {
            if let o = entry as? [String: Any], let b64 = o["data"] as? String, let d = Data(base64Encoded: b64) {
                return UIImage(data: d)
            }
        }
        note = (r["text"] as? String) ?? "没拿到画面"
        return nil
    }
}

struct RemoteMonitorView: View {
    let target: String
    @StateObject private var m = RemoteMonitor()
    @State private var playing: URL?
    @State private var playingEvent: MonitorEvent?
    @State private var editingRegions = false

    private let widths = [480, 640, 960]
    private func widthName(_ w: Int) -> String { [480: "标准", 640: "高清", 960: "超清"][w] ?? "\(w)" }

    var body: some View {
        Form {
            Section {
                Toggle(isOn: Binding(get: { m.on }, set: { v in Haptics.tap(); Task { await m.save(turnOn: v) } })) {
                    Label("移动侦测", systemImage: "figure.walk.motion").foregroundStyle(Theme.orangeText)
                }
                .disabled(!m.loaded)
                if !m.statusLine.isEmpty { Text(m.statusLine).font(.footnote).foregroundStyle(Theme.muted) }
                if !m.telegram.isEmpty { Text("Telegram：\(m.telegram)").font(.footnote).foregroundStyle(Theme.muted) }
                if !m.backup.isEmpty { Text("备份：\(m.backup)").font(.footnote).foregroundStyle(Theme.muted) }
                if !m.engineLine.isEmpty { Text("侦测：\(m.engineLine)").font(.footnote).foregroundStyle(Theme.muted) }
                if !m.note.isEmpty { Text(m.note).font(.footnote).foregroundStyle(Theme.orangeText) }
                if m.busy { ProgressView() }
            } footer: {
                Text("检测在那台安卓手机上跑：有动静就录（包括动静前几秒），先存在那台手机上，再慢慢备份到云盘，同时发 Telegram 提醒。安卓 0.12 以上还会认出动的是什么（人、猫、狗、车…），写在提醒和列表里，截图上框出来。那台手机要一直插着电。")
            }
            .listRowBackground(Theme.card)

            Section("设置") {
                VStack(alignment: .leading, spacing: 2) {
                    Text("灵敏度 \(Int(m.sensitivity))（越大越灵敏，误报多就调小）").font(.footnote).foregroundStyle(Theme.muted)
                    Slider(value: $m.sensitivity, in: 1...100, step: 1)
                }
                Button { editingRegions = true } label: {
                    Label(m.regions.isEmpty ? "只看画面的一部分…（现在看整个画面）" : "只看 \(m.regions.count) 个区域…", systemImage: "viewfinder")
                }
                Toggle(isOn: $m.eco) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("省电侦测")
                        Text(m.eco
                             ? "没动静时相机每秒只看 4 帧、不录像，有动静才开始录（动静前只留几张画面，最多 3 秒）。安卓 0.14 以上。"
                             : "编码器一直开着，能录到动静前 \(m.pre) 秒，但费电得多，要一直插着电。")
                            .font(.footnote).foregroundStyle(Theme.muted)
                    }
                }
                if m.eco && m.hasEngine {
                    VStack(alignment: .leading, spacing: 4) {
                        Picker("侦测引擎", selection: $m.engine) {
                            Text("Kotlin 基准").tag("kotlin")
                            Text("C++ 省电").tag("native")
                            Text("两个对比").tag("ab")
                        }.pickerStyle(.segmented)
                        Text(m.engine == "native"
                             ? "C++ 超低功耗版：没动静时每秒只看 2 帧，有变化升到 4 帧、连续 3 帧才算，误报少。安卓 0.29 以上。"
                             : m.engine == "ab"
                             ? "两个引擎看同一帧，按 C++ 的结果录像，状态里记下两个哪里不一样（用来比漏检和误报）。"
                             : "原来的版本：没动静时每秒看 4 帧、连续 2 帧算动。")
                            .font(.footnote).foregroundStyle(Theme.muted)
                    }
                }
                Stepper(m.eco ? "动静前留 \(min(m.pre, 3)) 秒画面" : "动静前录 \(m.pre) 秒", value: $m.pre, in: 0...10)
                Stepper("动静停了再录 \(m.post) 秒", value: $m.post, in: 5...120, step: 5)
                Toggle("录声音", isOn: $m.audio)
                Toggle("Telegram 提醒（带截图）", isOn: $m.notify)
                if m.notify {
                    Toggle(isOn: $m.people) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("只在认出人时提醒")
                            Text(m.objects.isEmpty
                                 ? "那台手机的安装包不带识别模型（或版本低于 0.12），开了也照常提醒"
                                 : "猫、狗、车这些照样录，只是不发提醒")
                                .font(.footnote).foregroundStyle(Theme.muted)
                        }
                    }
                    Stepper("两次提醒至少隔 \(m.cooldown) 分钟", value: $m.cooldown, in: 0...60)
                }
                Toggle("慢慢备份到云盘", isOn: $m.upload)
                Picker("镜头", selection: $m.lens) {
                    Text("后置").tag("back")
                    Text("前置").tag("front")
                }.pickerStyle(.segmented)
                Picker("清晰度", selection: $m.width) {
                    ForEach(widths, id: \.self) { w in Text(widthName(w)).tag(w) }
                }.pickerStyle(.segmented)
                Button {
                    Haptics.tap()
                    Task { await m.save() }
                } label: { Label("保存设置", systemImage: "checkmark.circle").foregroundStyle(Theme.orangeText) }
                .disabled(!m.loaded)
            }
            .listRowBackground(Theme.card)

            Section {
                Toggle(isOn: Binding(get: { m.sound }, set: { v in Haptics.tap(); Task { await m.save(soundOn: v) } })) {
                    Label("声音监听", systemImage: "ear").foregroundStyle(Theme.orangeText)
                }
                .disabled(!m.loaded || !m.hasSound)
                if m.loaded && !m.hasSound {
                    Text("那台手机的小橘遥控要更新到安卓 0.41 以上才有声音监听。").font(.footnote).foregroundStyle(Theme.muted)
                }
                if !m.soundLine.isEmpty { Text(m.soundLine).font(.footnote).foregroundStyle(Theme.muted) }
                if m.hasSound {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("灵敏度 \(Int(m.soundSens))（越大越灵敏，老是乱录就调小）").font(.footnote).foregroundStyle(Theme.muted)
                        Slider(value: $m.soundSens, in: 1...100, step: 1)
                    }
                    Stepper("有声音前留 \(m.soundPre) 秒", value: $m.soundPre, in: 0...10)
                    Stepper("安静 \(m.soundPost) 秒后停", value: $m.soundPost, in: 5...120, step: 5)
                    Toggle(isOn: $m.soundNotify) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Telegram 提醒")
                            Text("录到一段就发一句话（不带录音），两次至少隔 \(m.cooldown) 分钟，和移动侦测的提醒分开算。")
                                .font(.footnote).foregroundStyle(Theme.muted)
                        }
                    }
                    Button {
                        Haptics.tap()
                        Task { await m.save() }
                    } label: { Label("保存声音监听设置", systemImage: "checkmark.circle").foregroundStyle(Theme.orangeText) }
                    .disabled(!m.loaded)
                }
            } header: {
                Text("声音监听")
            } footer: {
                Text("平时只听不录：那台手机的麦克风一直开着，只算音量。有声音才录一段（只录声音，不开相机），录好的在下面「录好的」里，带喇叭图标，一样慢慢备份到云盘。冰箱、风扇这种一直响的声音，响一会儿就不算了。和移动侦测各开各的。麦克风一直开着比较费电，那台手机要一直插着电。")
            }
            .listRowBackground(Theme.card)

            Section("录好的") {
                if m.events.isEmpty {
                    Text(m.loaded ? "还没有" : "…").foregroundStyle(Theme.muted)
                }
                ForEach(m.events) { e in
                    Button {
                        guard m.opening.isEmpty else { return }
                        Haptics.tap()
                        Task { if let u = await m.open(e) { playing = u; playingEvent = e } }
                    } label: { row(e) }
                    .swipeActions {
                        Button(role: .destructive) { Task { await m.delete(e) } } label: { Label("删", systemImage: "trash") }
                    }
                }
                if !m.opening.isEmpty || (!m.note.isEmpty && !m.events.isEmpty) {
                    // 进度和出错的原因也写在列表这里（上面那行要滚回顶部才看得到）
                    Text(m.note.isEmpty ? "打开中…" : m.note).font(.footnote).foregroundStyle(Theme.orangeText)
                }
                if m.moreEvents {
                    Button("更早的…") { Task { await m.loadEvents(more: true) } }
                }
            }
            .listRowBackground(Theme.card)
        }
        .scrollContentBackground(.hidden)
        .background(Theme.bg)
        .navigationTitle("移动侦测")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await m.refresh(); await m.loadEvents() }
        .task {
            m.use(target)
            // 状态和列表同时问（以前一个问完再问另一个，列表要多等一个来回）
            async let st: Void = m.refresh()
            async let ev: Void = m.loadEvents()
            _ = await (st, ev)
        }
        .sheet(item: Binding(get: { playing.map { PlayItem(url: $0) } }, set: { playing = $0?.url })) { item in
            MonitorPlayer(url: item.url, fallback: {
                // 中转放不了：改从云盘整段下
                guard let e = playingEvent else { return nil }
                return await m.fetch(e, viaRelay: false)
            })
        }
        .sheet(isPresented: $editingRegions) {
            RegionEditor(monitor: m)
        }
    }

    private func row(_ e: MonitorEvent) -> some View {
        HStack(spacing: 10) {
            if let t = e.thumb {
                Image(uiImage: t).resizable().scaledToFill().frame(width: 64, height: 48).clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            } else if e.sound {
                RoundedRectangle(cornerRadius: 6).fill(Color.black.opacity(0.3)).frame(width: 64, height: 48)
                    .overlay { Image(systemName: "waveform").font(.title3).foregroundStyle(Theme.orangeText) }
            } else {
                RoundedRectangle(cornerRadius: 6).fill(Color.black.opacity(0.3)).frame(width: 64, height: 48)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(Self.time.string(from: e.at)).foregroundStyle(Theme.text)
                if !e.labels.isEmpty {
                    Text(e.labels).font(.footnote.weight(.semibold)).foregroundStyle(Theme.orangeText)
                }
                Text(e.sound ? "声音 · \(e.dur / 1000) 秒" : e.video ? "\(e.dur / 1000) 秒 · 动了 \(e.motions) 次" : "只有截图")
                    .font(.footnote).foregroundStyle(Theme.muted)
            }
            Spacer()
            if m.opening == e.name { ProgressView() }
            else if !e.uploaded.isEmpty || !e.parts.isEmpty { Image(systemName: "icloud.fill").foregroundStyle(Theme.muted) }
        }
    }

    private static let time: DateFormatter = { let f = DateFormatter(); f.dateFormat = "M月d日 HH:mm:ss"; return f }()
}

private struct PlayItem: Identifiable {
    let url: URL
    var id: String { url.path }
}

/// 放一段录音（声音监听录的 .wav）：打开就放，可以拖进度。
private struct SoundClipPlayer: View {
    let url: URL
    @State private var player: AVPlayer?

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "waveform").font(.system(size: 56)).foregroundStyle(Theme.orangeText)
            Text(url.deletingPathExtension().lastPathComponent).font(.footnote).foregroundStyle(Theme.muted)
            if let player {
                VideoPlayer(player: player).frame(height: 96).clipShape(RoundedRectangle(cornerRadius: 10))
            }
            Spacer()
        }
        .padding(.top, 24)
        .onAppear {
            // 手机侧面的静音键拨到静音时也要出声
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
            try? AVAudioSession.sharedInstance().setActive(true)
            if player == nil { player = AVPlayer(url: url) }
            player?.play()
        }
        .onDisappear { player?.pause() }
    }
}

/// 放一段录像（或听录音、看截图），可以存相册、分享。
/// url 可以是中转地址（边下边放）：20 秒还放不起来或者出错，就用 fallback 从云盘整段下了再放。
private struct MonitorPlayer: View {
    let url: URL
    var fallback: (() async -> URL?)? = nil
    @State private var current: URL?
    @State private var player: AVPlayer?
    @State private var saved = ""
    @State private var status = ""
    @State private var saving = false
    @Environment(\.dismiss) private var dismiss
    private var shown: URL { current ?? url }
    private var isSound: Bool { shown.pathExtension == "wav" }
    private var isPhoto: Bool { shown.pathExtension == "jpg" }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                if isPhoto, let img = UIImage(contentsOfFile: shown.path) {
                    Image(uiImage: img).resizable().scaledToFit()
                } else if isSound {
                    SoundClipPlayer(url: shown)
                } else if let player {
                    VideoPlayer(player: player)
                } else {
                    ProgressView()
                }
                if !status.isEmpty { Text(status).font(.footnote).foregroundStyle(Theme.muted) }
                if !saved.isEmpty { Text(saved).font(.footnote).foregroundStyle(Theme.muted) }
            }
            .padding()
            .background(Theme.bg)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .primaryAction) { ShareLink(item: shown) }
                ToolbarItem(placement: .bottomBar) {
                    if isSound {
                        Text("录音存不进相册，用右上角分享（可以存到「文件」）").font(.footnote).foregroundStyle(Theme.muted)
                    } else {
                        Button {
                            Task { await save() }
                        } label: { Label(saving ? "下载中…" : "存到相册", systemImage: "square.and.arrow.down") }
                        .disabled(saving)
                    }
                }
            }
        }
        .task { await play() }
        .onDisappear { player?.pause() }
    }

    private func play() async {
        guard !isPhoto, !isSound, player == nil else { return }
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
        let p = AVPlayer(url: shown)
        player = p
        p.play()
        guard !shown.isFileURL else { return }
        status = "从中转播放…"
        // 看中转放不放得起来
        for _ in 0..<40 {
            try? await Task.sleep(nanoseconds: 500_000_000)
            if Task.isCancelled { return }
            if p.currentItem?.status == .readyToPlay { status = ""; return }
            if p.currentItem?.status == .failed { break }
        }
        p.pause()
        guard let fallback else { status = "中转放不了"; return }
        player = nil
        status = "中转放不了，改从云盘下载（会慢一些）…"
        if let local = await fallback() {
            current = local
            status = ""
            let q = AVPlayer(url: local)
            player = q
            q.play()
        } else {
            status = "云盘也取不到"
        }
    }

    private func save() async {
        saving = true; defer { saving = false }
        var file = shown
        if !file.isFileURL {
            // 中转地址：先整段下到本机
            let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mov")
            guard await CloudFiles.downloadStream(file, to: tmp) else { saved = "下载失败，稍后再试"; return }
            file = tmp
        }
        if isPhoto, let img = UIImage(contentsOfFile: file.path) {
            UIImageWriteToSavedPhotosAlbum(img, nil, nil, nil); saved = "已存到相册"
        } else if UIVideoAtPathIsCompatibleWithSavedPhotosAlbum(file.path) {
            UISaveVideoAtPathToSavedPhotosAlbum(file.path, nil, nil, nil); saved = "已存到相册"
        } else {
            saved = "这个视频存不进相册，用右上角分享"
        }
    }
}

/// 框选只看哪几块：先让对方拍一张，在图上拖出方框（最多 4 个）。
private struct RegionEditor: View {
    @ObservedObject var monitor: RemoteMonitor
    @State private var image: UIImage?
    @State private var rects: [CGRect] = []
    @State private var drag: CGRect?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                if let image {
                    Image(uiImage: image).resizable().aspectRatio(contentMode: .fit)
                        .overlay {
                            GeometryReader { g in
                                ZStack(alignment: .topLeading) {
                                    ForEach(Array((rects + (drag.map { [$0] } ?? [])).enumerated()), id: \.offset) { _, r in
                                        Rectangle().strokeBorder(Theme.orangeText, lineWidth: 2)
                                            .background(Theme.orangeText.opacity(0.15))
                                            .frame(width: r.width * g.size.width, height: r.height * g.size.height)
                                            .offset(x: r.minX * g.size.width, y: r.minY * g.size.height)
                                    }
                                }
                                .frame(width: g.size.width, height: g.size.height, alignment: .topLeading)
                                .contentShape(Rectangle())
                                .gesture(DragGesture(minimumDistance: 4).onChanged { v in
                                    drag = norm(v.startLocation, v.location, g.size)
                                }.onEnded { v in
                                    let r = norm(v.startLocation, v.location, g.size)
                                    if r.width > 0.03 && r.height > 0.03 && rects.count < 4 { rects.append(r) }
                                    drag = nil
                                })
                            }
                        }
                    Text("在图上拖出要看的地方（最多 4 块）。不框 = 看整个画面。").font(.footnote).foregroundStyle(Theme.muted)
                } else if monitor.busy {
                    ProgressView("让对方拍一张…")
                } else {
                    Text(monitor.note.isEmpty ? "拿不到画面" : monitor.note).foregroundStyle(Theme.muted)
                    Button("再拍一张") { Task { image = await monitor.snapshot() } }
                }
                Spacer()
            }
            .padding()
            .background(Theme.bg)
            .navigationTitle("只看这些地方")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        monitor.regions = rects
                        Task { await monitor.save() }
                        dismiss()
                    }
                }
                ToolbarItem(placement: .bottomBar) {
                    Button("全部清掉") { rects = [] }.disabled(rects.isEmpty)
                }
            }
            .task {
                rects = monitor.regions
                if image == nil { image = await monitor.snapshot() }
            }
        }
    }

    private func norm(_ a: CGPoint, _ b: CGPoint, _ s: CGSize) -> CGRect {
        func c(_ v: CGFloat) -> CGFloat { min(max(v, 0), 1) }
        let x0 = c(min(a.x, b.x) / s.width), y0 = c(min(a.y, b.y) / s.height)
        let x1 = c(max(a.x, b.x) / s.width), y1 = c(max(a.y, b.y) / s.height)
        return CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)
    }
}
