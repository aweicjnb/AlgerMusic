// A bounded, categorical view of the Chrome DevTools Media domain for fixture runs.
const MAX_RECORDS = 2048;
const properties = new Set([
  'kAudioDecoderName',
  'kDemuxerName',
  'kRendererName',
  'kAudioCodecName',
  'kIsPlatformAudioDecoder',
  'kTotalBytes',
  'kAudioFramesDecoded'
]);
const knownEvents = new Set([
  'kWebMediaPlayerCreated',
  'kWebMediaPlayerDestroyed',
  'kLoad',
  'kPlay',
  'kPause',
  'kSeek',
  'kEnded',
  'kSuspended',
  'kResumed',
  'kPipelineStateChange',
  'kBufferingStateChanged'
]);

const label = (value) =>
  typeof value === 'string' && /^[A-Za-z][A-Za-z0-9 _:+-]{0,79}$/.test(value) ? value : undefined;
const categoryValue = (value) =>
  Number.isFinite(value) || typeof value === 'boolean' ? value : label(value);

function createMediaObserver() {
  const records = [];
  let source;
  let timeAnchor;
  let dropped = 0;
  const record = (kind, fields) => {
    if (records.length === MAX_RECORDS) {
      records.shift();
      dropped++;
    }
    records.push({ kind, source, receivedEpochMs: Date.now(), ...fields });
  };
  return {
    markSource(nextSource, anchor) {
      source = nextSource;
      timeAnchor = anchor;
      record('clock-anchor', anchor);
    },
    markWindow(mode, boundary, snapshot) {
      record('window', { mode, boundary, ...snapshot });
    },
    handle(message) {
      if (!source || !message.method?.startsWith('Media.')) return;
      const { playerId, events, errors, properties: changed } = message.params;
      if (message.method === 'Media.playerEventsAdded') {
        for (const event of events) {
          let data;
          try {
            data = JSON.parse(event.value);
          } catch {
            continue;
          }
          if (!data || typeof data !== 'object') continue;
          const audio = data.audio_buffering_state;
          const pipeline = data.pipeline_buffering_state;
          const pipelineState = label(data.pipeline_state);
          const name = knownEvents.has(data.event) ? data.event : undefined;
          if (!name && !audio && !pipeline && !pipelineState) continue;
          const estimatedEpoch =
            (timeAnchor.beforeEpochMs + timeAnchor.afterEpochMs) / 2 +
            (event.timestamp - timeAnchor.chromeTimestampSeconds) * 1000;
          const eventEpochMsApprox =
            Number.isFinite(estimatedEpoch) && Math.abs(Date.now() - estimatedEpoch) < 60000
              ? Math.round(estimatedEpoch)
              : undefined;
          record('media-event', {
            playerId,
            browserTimestampSeconds: event.timestamp,
            eventEpochMsApprox,
            name,
            pipelineState,
            audioState: label(audio?.state),
            audioReason: label(audio?.reason),
            pipelineBufferState: label(pipeline?.state),
            pipelineBufferReason: label(pipeline?.reason)
          });
        }
      } else if (message.method === 'Media.playerPropertiesChanged') {
        const values = Object.fromEntries(
          changed
            .filter(({ name }) => properties.has(name))
            .map(({ name, value }) => [name, categoryValue(value)])
            .filter(([, value]) => value !== undefined)
        );
        if (Object.keys(values).length) record('media-properties', { playerId, values });
      } else if (message.method === 'Media.playerErrorsRaised') {
        for (const error of errors) {
          record('media-error', {
            playerId,
            type: label(error.errorType),
            code: categoryValue(error.code)
          });
        }
      }
    },
    snapshot() {
      return { dropped, records };
    }
  };
}

module.exports = { createMediaObserver };
