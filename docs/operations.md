# Fleet operations

## Act on several machines

Tick machines in the fleet list and press **Pull work**, **Check updates**, **Update** or **Release** below it. A bar shows how many are done, the failed ones included. At the end, a line says how many worked, how many were not started, and which machines failed and why.

**Cancel queued targets** starts no more machines. What was already sent goes on, releases too.

**Retry failed targets** runs the last action again on the machines where it failed and where it can still be done. It leaves out those that worked and those that were not started; tick these again for a new action. A release or an update asks again before it starts.

A bulk release makes the same checks as the release of one machine. A retry after a lost answer sends the same key, so it does not run twice. The manager forgets these keys when it restarts, so look at the fleet if an answer was lost around a restart.

A deleted profile can be brought back from `.trash/`: [recovery](recovery.md#restore-a-profile).

## Paseo

Select a machine that runs the built-in **paseo** profile. The card **Paseo daemon** shows the version of the daemon, and how many agents it has and how many of them run, background agents included and archived ones not. The manager asks the daemon over SSH and takes only the counts. **Unavailable** can mean an older daemon, one that has not answered yet, a launch in a container, or an old profile: the manager finds the daemon through the profile's process on Linux.

To use the daemon from this computer, choose a free **Local Paseo port** and press **Start Paseo forward**. The manager runs `sortie port`, which goes through the session's SSH connection. Both ends listen on loopback only. The page shows the address on the computer where the manager runs. A Paseo client on that computer takes it, for example `paseo --host 127.0.0.1:6767 ls`.

The forward needs a `sortie` with `sortie port`, and an SSH server that allows TCP forwarding. Every local program on the manager's computer can then talk to the daemon, so use it only on a computer that you trust.

**Stop Paseo forward** ends the forward, and the daemon goes on. The forward also ends when the machine is released, when the manager is stopped in an orderly way, and at the next read of the fleet after the session was pruned or was removed outside the manager.
