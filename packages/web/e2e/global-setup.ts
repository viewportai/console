import { assertFixtureAlive } from "./helpers";

/** Runs after the fixture server is up: a fixture that died while seeding fails the run with its own log. */
export default async function globalSetup() {
  await assertFixtureAlive();
}
