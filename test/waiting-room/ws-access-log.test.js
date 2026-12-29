'use strict';

const { WS_ACCESS_LOG_FIELDS } = require('../../lib/waiting-room-stack/waiting-room-stack');

describe('waiting room WebSocket access log', () => {
  // $connect carries the user's token in its query string, so the log must never record the request itself.
  it('logs only fixed context fields, never the path, query string or body', () => {
    const values = Object.values(WS_ACCESS_LOG_FIELDS);
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      expect(value).toMatch(/^\$context\.[A-Za-z.]+$/);
      expect(value).not.toMatch(/querystring|path|\$input|\$request|body/i);
    }
  });

  it('records who connected and why a connection ended', () => {
    expect(WS_ACCESS_LOG_FIELDS).toMatchObject({
      ip: '$context.identity.sourceIp',
      userAgent: '$context.identity.userAgent',
      connectionId: '$context.connectionId',
      disconnectReason: '$context.disconnectReason',
    });
  });
});
