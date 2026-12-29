const { policyValidator } = require('./policy-header');

module.exports = policyValidator('reservation', {
  reservationContext: { type: 'object' },
});
