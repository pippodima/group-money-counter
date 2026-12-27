/**
 * What the app shows when something fails.
 *
 * Failures stay on the phone, since there is nowhere to report them to. So
 * they have to be visible to the one person who can do something about it.
 */

import { Component, type ReactNode } from 'react';
import { navigate } from '../lib/router.js';
import { dismissFailure, useLedger } from '../store/ledger.js';
import { Screen } from './Chrome.js';

/** A change that did not reach the disk, whichever screen it came from. */
export function FailureNotice() {
  const { failure } = useLedger();
  if (failure === undefined) return null;
  return (
    <div className="undobar failure" role="alert">
      <span>{failure}</span>
      <button type="button" onClick={dismissFailure}>
        Dismiss
      </button>
    </div>
  );
}

/**
 * Stands in for a screen that threw while drawing.
 *
 * Without it React takes the whole app down to a blank page, and the way to
 * the expense causing the trouble goes with it. Give it a `key` that changes
 * with the route, so that leaving the screen also leaves the error.
 */
export class ScreenBoundary extends Component<{ children: ReactNode }, { problem?: string }> {
  override state: { problem?: string } = {};

  static getDerivedStateFromError(cause: unknown) {
    return { problem: cause instanceof Error ? cause.message : String(cause) };
  }

  override render() {
    if (this.state.problem === undefined) return this.props.children;
    return (
      <Screen title="Something went wrong">
        <p className="lede" role="alert">
          This screen could not be shown. Nothing was deleted: everything is still on this phone.
        </p>
        <p className="lede small">
          The usual cause is an expense that does not add up. Open it from the list, check the
          amounts and save it again.
        </p>
        <div className="actions">
          <button type="button" className="primary" onClick={() => navigate('/')}>
            Go to expenses
          </button>
        </div>
        <p className="footnote">{this.state.problem}</p>
      </Screen>
    );
  }
}
