import Foundation
import PDFKit

let root = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "exports")
let names = ["report-body.pdf", "02-architecture.pdf"]
let result = PDFDocument()
for name in names {
    guard let document = PDFDocument(url: root.appendingPathComponent(name)) else {
        fatalError("Cannot read \(name)")
    }
    for index in 0..<document.pageCount {
        guard let page = document.page(at: index) else { fatalError("Missing PDF page") }
        result.insert(page, at: result.pageCount)
    }
}
let target = root.appendingPathComponent("HW2-2monty.pdf")
guard result.write(to: target) else { fatalError("Cannot write final PDF") }
print("Итоговый PDF HW2: \(result.pageCount) страниц, \(target.path)")
