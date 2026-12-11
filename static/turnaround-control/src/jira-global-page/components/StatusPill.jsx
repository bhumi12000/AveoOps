import React from 'react';

/**
 * Small coloured status label, shared by every tab.
 * @param {{ state: 'pass'|'fail'|'pending'|'idle'|'warn'|'info', children: React.ReactNode }} props
 */
export default function StatusPill({ state, children }) {
  return <span className={`pill pill-${state}`}>{children}</span>;
}

/**
 * Pill for a Jira status, coloured by its status category (To Do, In Progress, Done).
 * @param {{ status: {name: string, category: string} }} props
 */
export function JiraStatusPill({ status }) {
  const tone = status.category === 'done' ? 'pass' : status.category === 'indeterminate' ? 'info' : 'idle';
  return <StatusPill state={tone}>{status.name}</StatusPill>;
}
