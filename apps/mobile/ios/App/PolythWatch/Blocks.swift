import SwiftUI

/// Inline Markdown of one line: bold, code, links.
enum Inline {
    private final class Box {
        let text: AttributedString
        init(_ text: AttributedString) { self.text = text }
    }

    private static let read = NSCache<NSString, Box>()

    static func text(_ markdown: String) -> AttributedString {
        let key = markdown as NSString
        if let hit = read.object(forKey: key) { return hit.text }
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var text = (try? AttributedString(markdown: markdown, options: options)) ?? AttributedString(markdown)
        for run in text.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                text[run.range].swiftUI.font = .system(.footnote, design: .monospaced)
                text[run.range].swiftUI.foregroundColor = Theme.sky
            }
            if run.link != nil {
                text[run.range].swiftUI.foregroundColor = Theme.sky
                text[run.range].swiftUI.underlineStyle = .single
            }
        }
        read.setObject(Box(text), forKey: key)
        return text
    }

    /// The words without their marks.
    static func plain(_ markdown: String) -> String { String(text(markdown).characters) }
}

extension Array where Element == Block {
    /// The words alone, for reading aloud: no code, no pictures.
    var spoken: String {
        compactMap { block -> String? in
            switch block.kind {
            case .code, .rule, .skip: return nil
            case .row: return block.cells.map(Inline.plain).joined(separator: ", ")
            default: return Inline.plain(block.text)
            }
        }
        .filter { !$0.isEmpty }
        .joined(separator: "\n")
    }
}

/// An answer as the watch draws it.
struct BlocksView: View, Equatable {
    let blocks: [Block]

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                BlockView(block: block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct BlockView: View {
    let block: Block

    var body: some View {
        switch block.kind {
        case .paragraph:
            Text(Inline.text(block.text)).font(.body)
        case .heading:
            Text(Inline.text(block.text))
                .font(.system(block.depth <= 2 ? .headline : .subheadline, design: .rounded, weight: .bold))
                .padding(.top, 3)
                .accessibilityAddTraits(.isHeader)
        case .item:
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                marker
                Text(Inline.text(block.text))
                    .font(.body)
                    .foregroundStyle(block.done == true ? .secondary : .primary)
            }
            .padding(.leading, CGFloat(min(block.depth, 4) - 1) * 10)
        case .quote:
            Text(Inline.text(block.text))
                .font(.callout)
                .foregroundStyle(.secondary)
                .padding(.leading, 11)
                .overlay(alignment: .leading) { Capsule().fill(Theme.sky.opacity(0.6)).frame(width: 3) }
        case .code:
            Text(block.text)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(.white.opacity(0.9))
                .card(inset: 9)
        case .row:
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(block.cells.enumerated()), id: \.offset) { index, cell in
                    Text(Inline.text(cell))
                        .font(index == 0 ? .callout.weight(.semibold) : .footnote)
                        .foregroundStyle(index == 0 ? .primary : .secondary)
                }
            }
            .card(inset: 9)
        case .rule:
            Rectangle().fill(.white.opacity(0.18)).frame(height: 1).padding(.vertical, 2)
        case .skip:
            HStack(spacing: 8) {
                Image(systemName: picture).foregroundStyle(Theme.sky)
                VStack(alignment: .leading, spacing: 1) {
                    Text(block.cells.first.map(Inline.plain) ?? name).font(.footnote.weight(.semibold)).lineLimit(3)
                    Text(tr("On your iPhone or computer")).font(.caption2).foregroundStyle(.secondary)
                }
            }
            .card(inset: 9)
        }
    }

    @ViewBuilder
    private var marker: some View {
        if let done = block.done {
            Image(systemName: done ? "checkmark.circle.fill" : "circle")
                .font(.footnote)
                .foregroundStyle(done ? Theme.green : .secondary)
        } else if let number = block.number {
            Text("\(number).").font(.system(.footnote, design: .rounded, weight: .bold)).foregroundStyle(Theme.sky)
        } else {
            Circle().fill(Theme.sky).frame(width: 5, height: 5).alignmentGuide(.firstTextBaseline) { $0[.bottom] + 3 }
        }
    }

    private var picture: String {
        switch block.text {
        case "image": return "photo"
        case "diagram": return "point.3.connected.trianglepath.dotted"
        case "chart": return "chart.bar.xaxis"
        case "file": return "doc"
        case "form": return "list.bullet.rectangle"
        default: return "macwindow"
        }
    }

    private var name: String {
        switch block.text {
        case "image": return tr("A picture")
        case "diagram": return tr("A diagram")
        case "chart": return tr("A chart")
        case "file": return tr("A file")
        case "form": return tr("A form")
        default: return tr("A page")
        }
    }
}
