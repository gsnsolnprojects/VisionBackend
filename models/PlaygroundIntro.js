const mongoose = require('mongoose');

/**
 * A student has been through the Playground's Introduction. Kept per person, apart from their
 * levels, so it follows them to any computer; resetting or deleting the company removes it.
 */
const playgroundIntroSchema = new mongoose.Schema({
  company: { type: String, required: true },
  userId: { type: String, required: true },
  doneAt: { type: Date, default: Date.now },
});

playgroundIntroSchema.index({ userId: 1, company: 1 }, { unique: true });

module.exports = mongoose.model('PlaygroundIntro', playgroundIntroSchema);
