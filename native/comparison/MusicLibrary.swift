// Read-only MusicKit adapter, based on Spotify AM Sync's paginated library
// traversal (f057e9c). No playback, Apple events, catalog key or user token.
import Foundation
import MusicKit

private struct SongInfo: Encodable {
    let id: String
    let title: String
    let artist: String
    let album: String
    let durationMs: Int?
    let isrcs: [String]
    let explicit: Bool?
    let appleUrl: String?

    init(_ song: Song) {
        id = song.id.rawValue
        title = song.title
        artist = song.artistName
        album = song.albumTitle ?? ""
        durationMs = song.duration.flatMap { value in
            value.isFinite && value > 0 && value < 86400 ? Int((value * 1000).rounded()) : nil
        }
        isrcs = song.isrc.map { [$0] } ?? []
        appleUrl = song.url?.host == "music.apple.com" ? song.url?.absoluteString : nil
        switch song.contentRating {
        case .explicit: explicit = true
        case .clean: explicit = false
        default: explicit = nil
        }
    }
}

@main
struct MusicLibraryReader {
    static func stop(_ message: String) -> Never {
        FileHandle.standardError.write(Data((message + "\n").utf8))
        exit(1)
    }

    static func main() async {
        // Only the user's Connect action may present an authorization prompt.
        let action = CommandLine.arguments.dropFirst().first
        if action == "authorize" {
            guard await MusicAuthorization.request() == .authorized else { stop("permission") }
        } else if action != "read" {
            stop("command")
        }
        guard MusicAuthorization.currentStatus == .authorized else { stop("permission") }
        var songs: [SongInfo] = []
        var ids = Set<String>()
        var firstPage: [String] = []
        do {
            while true {
                var request = MusicLibraryRequest<Song>()
                request.includeOnlyDownloadedContent = false
                request.limit = 1000
                request.offset = songs.count
                let page = try await request.response().items
                if page.isEmpty { break }
                if songs.isEmpty { firstPage = page.map { $0.id.rawValue } }
                for song in page {
                    let info = SongInfo(song)
                    guard !info.id.isEmpty, ids.insert(info.id).inserted else { stop("incomplete") }
                    songs.append(info)
                }
                if songs.count > 250_000 { stop("size") }
            }
            if songs.count > firstPage.count {
                var check = MusicLibraryRequest<Song>()
                check.includeOnlyDownloadedContent = false
                check.limit = firstPage.count
                let current = try await check.response().items.map { $0.id.rawValue }
                guard current == firstPage else { stop("incomplete") }
            }
            guard MusicAuthorization.currentStatus == .authorized else { stop("permission") }
            FileHandle.standardOutput.write(try JSONEncoder().encode(songs))
        } catch {
            stop("incomplete")
        }
    }
}
