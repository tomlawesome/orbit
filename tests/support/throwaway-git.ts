/**
 * Keeps the machine's own git settings out of the unit suite (#1990, T-H1).
 *
 * Many tests make a throwaway repository and commit in it. With the
 * developer's settings in force each of those commits ran that machine's
 * commit hook, and on a loaded host the tests ran out of time.
 *
 * Only the user and system settings files are shut out. Settings passed
 * through the environment stay: CI trusts its checkout that way.
 *
 * A file run by node's own runner (`node:test`) does not load this and sets
 * the same two itself; so does a test that starts git with an environment
 * built from scratch that carries the real HOME.
 */
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
