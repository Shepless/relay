import { LIFECYCLE_STATES } from '@relay-v3/contract';

export function App() {
  return (
    <main>
      <h1>Relay</h1>
      <ol aria-label="Lifecycle">
        {LIFECYCLE_STATES.map((state) => (
          <li key={state}>{state}</li>
        ))}
      </ol>
    </main>
  );
}
