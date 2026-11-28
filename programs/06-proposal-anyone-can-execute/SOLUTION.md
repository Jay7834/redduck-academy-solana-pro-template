# Solution

## Why anyone may execute

- **Why it is safe:** Every parameter of the deferred action—the target `program_id`, the exact ordered account list (`metas`, including each account's `pubkey`, `is_writable`, and `is_signer`), the instruction `data` bytes, and `expires_at`—is committed on-chain inside the `Proposal` PDA at `create_proposal` time and never changes. Execution is unlocked only after distinct multisig members sign `approve` until `proposal.approvals >= config.threshold`, and `executed = true` is persisted before the CPI so the proposal runs at most once. Because the authorization and payload are already finalized on-chain, the `Execute` accounts context requires **no admin and no member signature**—the caller only submits and pays the Solana transaction fee.
- **What the executor can change:** Only **when** to submit the execute transaction (within the window after reaching `threshold` and up to `expires_at`) and which wallet pays the transaction / priority fee.
- **What the executor cannot change:** The executor cannot substitute or reorder accounts, alter `is_writable` or `is_signer` privileges, change the target `program_id`, modify `proposal.data`, execute below `threshold`, execute past `expires_at`, or execute the same proposal twice. Any account, writability, signer, or program deviation is rejected with `AccountMismatch`.

## What the PDA signs

- **What the vault PDA signs:** During `execute`, the vault PDA (`seeds = [b"vault", &[config.vault_bump]]`) signs **only the single CPI instruction** assembled directly from `proposal.program_id`, `proposal.metas`, and `proposal.data` via `invoke_signed`.
- **Why it cannot sign anything outside the proposal account:**
  1. The `Instruction` passed to `invoke_signed` is constructed exclusively from the stored `Proposal` fields (`program_id`, `metas`, `data`), never from executor-supplied instruction data or an arbitrary program ID.
  2. The `signer_seeds` (`&[b"vault", &[config.vault_bump]]`) are scoped strictly to that single `invoke_signed` call; the Solana runtime grants PDA signer authority only for `vault`'s key inside that CPI and never to other accounts or instructions.
  3. `execute` enforces that `meta.is_signer` may only be `true` when `meta.pubkey == vault.key()`, and that no other `remaining_accounts` entry is a signer (`account.is_signer` is allowed only for `vault`), preventing a proposal or executor from smuggling another account's signature into the CPI.
  4. `proposal.executed = true` is written and flushed via `proposal.exit(ctx.program_id)?` before `invoke_signed`, blocking reentrant CPIs from making the vault PDA sign the proposal a second time.

## What stays with the members

- **Creating proposals (`create_proposal`):** Requires a member's signature (`config.is_member(&proposer.key())`), preventing arbitrary wallets from spamming proposals or squatting on proposal IDs.
- **Approving proposals (`approve`):** Requires individual member signatures (`config.is_member(&member)`), deduplicated in `proposal.approved_by`, up to `config.threshold`. Only members hold decision-making authority over what the treasury does.
- **Early cancellation (`cancel` before `expires_at`):** Requires either `proposal.proposer` or a multisig member (`config.is_member(&caller)`), so an outsider cannot cancel an active proposal while members are still reviewing or collecting approvals.
- **Why execution and expiry cleanup do not stay with members:** Once `threshold` approvals are reached, requiring an admin or member key at execution adds an unnecessary single point of failure and liveness bottleneck for an already-approved decision; once `expires_at` passes without execution, anyone can clean up the dead proposal without waiting on members.

## The exits

- **Who pays for the proposal account until then:** The **proposer** pays the rent-exempt lamports when `create_proposal` initializes the `Proposal` PDA (`payer = proposer`). Treasury tokens stay untouched in the `vault`-owned treasury token account and are never moved if the proposal does not execute.
- **How a proposal that never reaches the threshold ends:**
  1. **Cancelled early (`cancel` at `now <= expires_at`):** `proposal.proposer` or any multisig member can call `cancel` on any unexecuted proposal, closing the `Proposal` PDA (`close = proposer`) and returning all of its rent lamports to `proposal.proposer`.
  2. **Expired (`cancel` at `now > expires_at`):** Past `expires_at`, `execute` refuses with `Expired`, and **any wallet** (proposer, member, or third-party keeper/stranger) can call `cancel` to close the expired, unexecuted proposal and return its rent lamports to `proposal.proposer`.
  3. **Already executed (`proposal.executed == true`):** `cancel` refuses with `AlreadyExecuted` both before and after `expires_at`, keeping the `Proposal` PDA closed to cancellation so the executed flag cannot be erased to reuse the same proposal ID.
