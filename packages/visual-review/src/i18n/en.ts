/**
 * Canonical English messages owned by the visual-review package. Every other
 * locale in this directory is checked against these keys.
 */
export const en = {
  "visualreview.mode.comment": "Comment",
  "visualreview.tool.mark": "Pin or area",
  "visualreview.tool.ellipse": "Ellipse",
  "visualreview.tool.polygon": "Polygon",
  "visualreview.tool.undo": "Remove the last mark",
  "visualreview.hint.image": "Click to pin · drag to mark an area",
  "visualreview.hint.imageTouch": "Tap to pin · drag to mark an area",
  "visualreview.hint.polygon": "Click each corner · Enter closes the shape",
  "visualreview.hint.polygonTouch": "Tap each corner · tap the first one to close",
  "visualreview.hint.page": "Click an element to comment on it",
  "visualreview.hint.pageTouch": "Tap an element to comment on it",
  "visualreview.comment.placeholder": "What is wrong here?",
  "visualreview.comment.done": "Done",
  "visualreview.comment.delete": "Remove this note",
  "visualreview.comment.label": "Note {number}",
  "visualreview.shape.pin": "pin",
  "visualreview.shape.rect": "area",
  "visualreview.shape.ellipse": "ellipse",
  "visualreview.shape.polygon": "polygon",
  "visualreview.send": "Send · {count}",
  "visualreview.sendEmpty": "Send",
  "visualreview.toMessage": "Add to message",
  "visualreview.error.attach": "The review could not be attached: {reason}",
  "visualreview.page.comment": "Comment on the page",
  "visualreview.hint.web": "Click an element · drag to mark an area",
  "visualreview.hint.webTouch": "Tap an element · drag to mark an area",
  "visualreview.error.protected": "This page cannot be captured as a picture: a saved credential was used on it.",
  "visualreview.error.snapshot": "The page could not be captured: {reason}",
} as const;

export type VisualReviewMessageKey = keyof typeof en;
export type VisualReviewMessages = Record<VisualReviewMessageKey, string>;
