/** Harness self-test: top-level declarations shared with other files. */
const SELF = { answer: 41 };
let counter_ = 0;
class Widget {
  constructor(n) { this.n = n; }
  double() { return this.n * 2; }
}
function bump_() { counter_ += 1; return counter_; }
