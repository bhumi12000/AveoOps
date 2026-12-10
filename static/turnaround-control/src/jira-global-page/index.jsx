/**
 * Browser entry point for the AveoOps Custom UI.
 *
 * Custom UI is a normal React app that Jira loads inside an iframe. Before
 * rendering, we ask Forge to apply the user's Jira theme (light or dark) so the
 * Atlassian design tokens (CSS variables such as --ds-text) match the host page.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { view } from '@forge/bridge';
import App from './App';

import '@atlaskit/css-reset';
import './styles.css';

// Theming is cosmetic: if it fails, still render the app with fallback colours.
view.theme.enable().catch(() => {});

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
