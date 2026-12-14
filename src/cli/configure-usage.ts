// Argument-count checks of `orbit configure`, kept apart from orbit.ts (which
// runs the CLI when imported) so a test can call them without a child process.

export const SET_DEPLOYMENT_PROFILE_USAGE = "orbit: usage: orbit configure --set-deployment-profile <standard|processing>";

/**
 * The usage line when `--set-deployment-profile` was given the wrong number of
 * arguments after the flag (one or two: the preset and an optional model),
 * undefined when the count is fine.
 */
export function setDeploymentProfileUsage(rest: readonly string[]): string | undefined {
  return rest.length < 1 || rest.length > 2 ? SET_DEPLOYMENT_PROFILE_USAGE : undefined;
}
