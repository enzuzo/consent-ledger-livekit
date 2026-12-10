import { useState } from 'react';
import { RECORDING_TEXT, type RecordingList } from '../../shared/contracts';
import { api, problemText, timeOf } from '../api';
import { Icon, Pill, RECORDING_TONE } from './ui';

/**
 * The host's view of what was recorded in a meeting, and links to open the files. Links come from
 * the server only when asked and stop working after a few minutes, so Refresh gets new ones.
 */
export function RecordingsPanel({ sessionId }: { sessionId: string }) {
  const [list, setList] = useState<{ data: RecordingList; at: Date } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      setList({ data: await api.recordings(sessionId), at: new Date() });
    } catch (problem) {
      setError(problemText(problem));
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="stack" aria-labelledby="recordings-heading">
      <h2 id="recordings-heading" className="visually-hidden">Recordings</h2>
      <div className="page-header">
        <p className="muted section-intro">
          Each recording is one participant's audio and video, stored as an MP4 in the recordings bucket. File names are
          random; this list is how a file is matched to a person.
        </p>
        <button type="button" className="secondary" onClick={() => void load()} disabled={loading}>
          <Icon name="refresh" />
          {loading ? 'Loading...' : list ? 'Refresh' : 'Show recordings'}
        </button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {list && !list.data.viewable && (
        <p className="warning">
          Opening files is off: the server has no key that can read the bucket (CONSENT_LEDGER_DEMO_BUCKET_READ_ACCESS_KEY and
          CONSENT_LEDGER_DEMO_BUCKET_READ_SECRET). The list below still shows what was recorded.
        </p>
      )}
      {list && (list.data.recordings.length === 0 ? (
        <div className="card pad empty-card">
          <p>Nothing has been recorded in this meeting.</p>
        </div>
      ) : (
        <div className="card table-card">
          <div className="table-wrap">
            <table>
              <caption>
                {list.data.recordings.length} recording(s), as of {timeOf(list.at)}.
                {list.data.viewable && ` Links work for ${Math.round(list.data.linkSeconds / 60)} minutes.`}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Participant</th>
                  <th scope="col">Recording</th>
                  <th scope="col">File</th>
                </tr>
              </thead>
              <tbody>
                {list.data.recordings.map((item, index) => (
                  <tr key={`${item.file ?? 'pending'}-${index}`}>
                    <th scope="row">{item.displayName}<span className="detail mono">{item.participantId}</span></th>
                    <td><Pill tone={RECORDING_TONE[item.state]}>{RECORDING_TEXT[item.state]}</Pill></td>
                    <td>
                      {item.link ? (
                        <a className="external" href={item.link} target="_blank" rel="noopener noreferrer">
                          Open
                          <Icon name="external" size={13} />
                        </a>
                      ) : (
                        <span className="muted">
                          {item.state === 'finished' || item.state === 'failed' ? 'Not available' : 'Not ready yet'}
                        </span>
                      )}
                      {item.file && <span className="detail mono">{item.file}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </section>
  );
}
