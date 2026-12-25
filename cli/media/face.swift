// Finds the face in a video with Apple's Vision framework. Prints one line per sample: "t cx cy h"
// (seconds, face centre x/y and height as fractions of the frame, y from the top), or "t" alone when
// no face was found. usage: swift face.swift <video> <samples per second>
import AVFoundation
import Foundation
import Vision

let args = CommandLine.arguments
guard args.count >= 3, let rate = Double(args[2]), rate > 0 else {
  FileHandle.standardError.write(Data("usage: face.swift <video> <samples per second>\n".utf8))
  exit(2)
}

func generator() -> AVAssetImageGenerator {
  let gen = AVAssetImageGenerator(asset: AVURLAsset(url: URL(fileURLWithPath: args[1])))
  gen.appliesPreferredTrackTransform = true
  gen.requestedTimeToleranceBefore = CMTime(value: 1, timescale: 30)
  gen.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 30)
  gen.maximumSize = CGSize(width: 960, height: 540)
  return gen
}

func line(_ t: Double, _ image: CGImage?) -> String {
  guard let image else { return String(format: "%.3f", t) }
  let request = VNDetectFaceRectanglesRequest()
  try? VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
  let faces = request.results ?? []
  // The speaker is the biggest face (a video on a shelf or a phone in hand has smaller ones).
  if let f = faces.max(by: { $0.boundingBox.width * $0.boundingBox.height < $1.boundingBox.width * $1.boundingBox.height }) {
    let b = f.boundingBox
    return String(format: "%.3f %.4f %.4f %.4f", t, b.midX, 1 - b.midY, b.height)
  }
  return String(format: "%.3f", t)
}

let gen = generator()
let duration = CMTimeGetSeconds(gen.asset.duration)
var times: [Double] = []
while Double(times.count) / rate < duration { times.append(Double(times.count) / rate) }
func at(_ t: Double) -> CMTime { CMTime(seconds: t, preferredTimescale: 600) }

// Frames are asked for 150 at a time: each batch is read front to back, once. Asked for one at a time, every frame
// is decoded again from the last keyframe. (Asked for all at once, their pictures pile up in memory.)
var lines = [String?](repeating: nil, count: times.count)
let lock = NSLock()
let answers = DispatchSemaphore(value: 0)
let room = DispatchSemaphore(value: 4) // frames in Vision at the same time
batches: for first in stride(from: 0, to: times.count, by: 150) {
  let batch = times[first..<min(first + 150, times.count)]
  gen.generateCGImagesAsynchronously(forTimes: batch.map { NSValue(time: at($0)) }) { asked, image, _, _, _ in
    guard let image else { answers.signal(); return }
    room.wait()
    DispatchQueue.global().async {
      let k = Int((asked.seconds * rate).rounded())
      let found = autoreleasepool { line(times[k], image) }
      lock.withLock { lines[k] = found }
      room.signal()
      answers.signal()
    }
  }
  for _ in batch { if answers.wait(timeout: .now() + 30) == .timedOut { break batches } }
}

// Frames that didn't come are asked for one at a time. A batch gives nothing where the picture stands still for longer
// than the tolerance (variable frame rate) or is damaged, and this is the way on if macOS stops answering.
var out = lock.withLock { lines }
let single = generator()
for (k, t) in times.enumerated() where out[k] == nil {
  out[k] = line(t, try? single.copyCGImage(at: at(t), actualTime: nil))
}
for l in out { print(l!) }
