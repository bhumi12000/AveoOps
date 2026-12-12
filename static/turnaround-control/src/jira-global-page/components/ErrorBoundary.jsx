/**
 * Catches any error thrown while React renders the page (for example a view
 * with a field missing that a component did not expect), so the user sees a
 * readable message and a way out instead of a blank iframe.
 *
 * React only supports this as a class component: there is no hook for
 * `componentDidCatch` / `getDerivedStateFromError`.
 */
import React from 'react';

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
    this.reset = this.reset.bind(this);
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // Visible in the browser console for whoever debugs it; never shown raw.
    console.error('AveoOps page error', error, info?.componentStack);
  }

  reset() {
    this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="notice notice-fail" role="alert">
        <p>
          <strong>This part of AveoOps could not be shown.</strong>
        </p>
        <p>Nothing was changed in Jira. Try again; if it keeps happening, reload the page.</p>
        <button type="button" className="secondary" onClick={this.reset}>
          Try again
        </button>
      </div>
    );
  }
}
