import { assert } from "chai";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";

import {
  getTime,
  numToHex,
  oneToken,
  processTransaction,
  sendIxs,
  timeTravel,
  tokenBalance,
} from "../helpers";
import { MultisigFixture, setupMultisig } from "./fixture";
import { approve, cancel, createProposal, execute, treasuryTransfer } from "./actions";

/** Helper asserting a transaction reverts with either the Anchor error name or hex error code. */
const expectMultisigError = async (
  promise: Promise<unknown>,
  errorName: string,
  errorCode: number,
) => {
  try {
    await promise;
  } catch (err: any) {
    const msg = err.toString();
    const hex = numToHex(errorCode);
    if (msg.includes(errorName) || msg.includes(hex)) {
      return;
    }
    throw new Error(
      `Expected revert with ${errorName} (${hex}), got: ${msg}`,
    );
  }
  throw new Error(`Expected revert with ${errorName}, but succeeded`);
};

/** Freshly generates a stranger keypair, verifies it is outside the multisig member set, and funds it with SOL. */
const createVerifiedStranger = async (env: MultisigFixture): Promise<Keypair> => {
  const stranger = Keypair.generate();

  // Prove stranger is not among the multisig members and not the admin
  const config = await env.program.account.config.fetch(env.config);
  const memberKeys = config.members.slice(0, config.memberCount);
  for (const member of memberKeys) {
    assert.isFalse(
      member.equals(stranger.publicKey),
      "Stranger must not match any multisig member",
    );
  }
  assert.isFalse(
    config.admin.equals(stranger.publicKey),
    "Stranger must not match multisig admin",
  );

  // Fund stranger with SOL for transaction execution fees
  await processTransaction(
    env.context,
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: env.payer.publicKey,
        toPubkey: stranger.publicKey,
        lamports: 1_000_000_000,
      }),
    ),
    [env.payer],
  );

  return stranger;
};

const getLamports = async (
  env: MultisigFixture,
  address: PublicKey,
): Promise<bigint> => {
  const acc = await env.context.banksClient.getAccount(address);
  return BigInt(acc?.lamports ?? 0);
};

describe("06-proposal-anyone-can-execute", () => {
  let env: MultisigFixture;

  beforeEach(async () => {
    env = await setupMultisig();
  });

  it("executes an approved transfer from the treasury with the vault PDA signing", async () => {
    const [admin, bob] = env.members;
    const bobTokens = env.memberTokens(bob.publicKey);
    const transfer = treasuryTransfer(env, bobTokens, oneToken().muln(50));

    await createProposal(env, 1, bob, transfer);
    await approve(env, 1, admin);
    await approve(env, 1, bob);

    const before = await tokenBalance(env.context, bobTokens);
    await execute(env, 1, env.stranger, transfer);
    const after = await tokenBalance(env.context, bobTokens);

    assert.equal((after - before).toString(), oneToken().muln(50).toString());
    const proposal = await env.program.account.proposal.fetch(env.proposal(1));
    assert.isTrue(proposal.executed);
  });

  it("shows a freshly created stranger (definitely not a member) executing an approved proposal with no admin or member key", async () => {
    const [admin, bob] = env.members;
    const bobTokens = env.memberTokens(bob.publicKey);
    const transfer = treasuryTransfer(env, bobTokens, oneToken().muln(30));

    await createProposal(env, 2, bob, transfer);
    await approve(env, 2, admin);
    await approve(env, 2, bob);

    // 1. Freshly create a stranger keypair and verify it is not a member or admin
    const stranger = await createVerifiedStranger(env);

    // 2. Build and send execute signed ONLY by the stranger (no admin, no member key)
    const before = await tokenBalance(env.context, bobTokens);
    const ix = await env.program.methods
      .execute()
      .accountsPartial({ proposal: env.proposal(2) })
      .remainingAccounts([
        ...transfer.keys.map((k) => ({
          pubkey: k.pubkey,
          isSigner: false,
          isWritable: k.isWritable,
        })),
        { pubkey: transfer.programId, isSigner: false, isWritable: false },
      ])
      .instruction();
    await sendIxs(env.context, [stranger], ix);
    const after = await tokenBalance(env.context, bobTokens);

    assert.equal((after - before).toString(), oneToken().muln(30).toString());
    const proposal = await env.program.account.proposal.fetch(env.proposal(2));
    assert.isTrue(proposal.executed);
  });

  it("refuses execute below the approval threshold", async () => {
    const [, bob] = env.members;
    const bobTokens = env.memberTokens(bob.publicKey);
    const transfer = treasuryTransfer(env, bobTokens, oneToken().muln(20));

    const stranger = await createVerifiedStranger(env);

    // Threshold is 2: 0 approvals must fail
    await createProposal(env, 3, bob, transfer);
    await expectMultisigError(
      execute(env, 3, stranger, transfer),
      "NotApproved",
      6004,
    );

    // 1 approval (< threshold 2) must still fail
    await approve(env, 3, bob);
    await expectMultisigError(
      execute(env, 3, stranger, transfer),
      "NotApproved",
      6004,
    );
  });

  it("refuses a second execute of the same proposal", async () => {
    const [admin, bob] = env.members;
    const bobTokens = env.memberTokens(bob.publicKey);
    const transfer = treasuryTransfer(env, bobTokens, oneToken().muln(10));

    await createProposal(env, 4, bob, transfer);
    await approve(env, 4, admin);
    await approve(env, 4, bob);

    const stranger = await createVerifiedStranger(env);

    // First execution succeeds
    const before = await tokenBalance(env.context, bobTokens);
    await execute(env, 4, stranger, transfer);
    const afterFirst = await tokenBalance(env.context, bobTokens);
    assert.equal(
      (afterFirst - before).toString(),
      oneToken().muln(10).toString(),
    );

    // Second execution must be refused and leave balances unchanged
    await expectMultisigError(
      execute(env, 4, stranger, transfer),
      "AlreadyExecuted",
      6005,
    );
    const afterSecond = await tokenBalance(env.context, bobTokens);
    assert.equal(afterSecond.toString(), afterFirst.toString());
  });

  it("refuses execute with a changed account list, writability, signers, order, or program", async () => {
    const [admin, bob] = env.members;
    const bobTokens = env.memberTokens(bob.publicKey);
    const transfer = treasuryTransfer(env, bobTokens, oneToken().muln(15));

    await createProposal(env, 5, bob, transfer);
    await approve(env, 5, admin);
    await approve(env, 5, bob);

    const stranger = await createVerifiedStranger(env);

    // Case A: Divert tokens by swapping destination with stranger's public key
    const fakeTransfer = treasuryTransfer(env, stranger.publicKey, oneToken().muln(15));
    await expectMultisigError(
      execute(env, 5, stranger, fakeTransfer),
      "AccountMismatch",
      6006,
    );

    // Case B: Tamper with writability flags
    const tamperedWritability = [
      ...transfer.keys.map((k, idx) => ({
        pubkey: k.pubkey,
        isSigner: false,
        isWritable: idx === 0 ? !k.isWritable : k.isWritable,
      })),
      { pubkey: transfer.programId, isSigner: false, isWritable: false },
    ];
    await expectMultisigError(
      execute(env, 5, stranger, transfer, tamperedWritability),
      "AccountMismatch",
      6006,
    );

    // Case C: Wrong account order (swap source and destination)
    const reorderedAccounts = [
      { pubkey: transfer.keys[1].pubkey, isSigner: false, isWritable: transfer.keys[1].isWritable },
      { pubkey: transfer.keys[0].pubkey, isSigner: false, isWritable: transfer.keys[0].isWritable },
      { pubkey: transfer.keys[2].pubkey, isSigner: false, isWritable: false },
      { pubkey: transfer.programId, isSigner: false, isWritable: false },
    ];
    await expectMultisigError(
      execute(env, 5, stranger, transfer, reorderedAccounts),
      "AccountMismatch",
      6006,
    );

    // Case D: Tamper with target program (e.g. SystemProgram instead of TokenProgram)
    const tamperedProgram = [
      ...transfer.keys.map((k) => ({
        pubkey: k.pubkey,
        isSigner: false,
        isWritable: k.isWritable,
      })),
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ];
    await expectMultisigError(
      execute(env, 5, stranger, transfer, tamperedProgram),
      "AccountMismatch",
      6006,
    );

    // Case E: Wrong account count (missing program account)
    const missingProgram = transfer.keys.map((k) => ({
      pubkey: k.pubkey,
      isSigner: false,
      isWritable: k.isWritable,
    }));
    await expectMultisigError(
      execute(env, 5, stranger, transfer, missingProgram),
      "AccountMismatch",
      6006,
    );

    // Case F: Executor passes a non-vault signer in remaining accounts
    const nonVaultSignerTx = SystemProgram.transfer({
      fromPubkey: env.vault,
      toPubkey: stranger.publicKey,
      lamports: 1000,
    });
    // Store stranger as non-signer, then pass stranger with isSigner: true at execute time
    const storedNonSignerProposal = new TransactionInstruction({
      programId: nonVaultSignerTx.programId,
      keys: [
        { pubkey: env.vault, isSigner: true, isWritable: true },
        { pubkey: stranger.publicKey, isSigner: false, isWritable: true },
      ],
      data: nonVaultSignerTx.data,
    });
    await createProposal(env, 10, bob, storedNonSignerProposal);
    await approve(env, 10, admin);
    await approve(env, 10, bob);

    const smuggledSignerAccounts = [
      { pubkey: env.vault, isSigner: false, isWritable: true },
      { pubkey: stranger.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ];
    await expectMultisigError(
      execute(env, 10, stranger, storedNonSignerProposal, smuggledSignerAccounts),
      "AccountMismatch",
      6006,
    );

    // Case G: Stored meta marks a non-vault account as signer
    const badSignerMetaProposal = new TransactionInstruction({
      programId: nonVaultSignerTx.programId,
      keys: [
        { pubkey: env.vault, isSigner: true, isWritable: true },
        { pubkey: bob.publicKey, isSigner: true, isWritable: false },
      ],
      data: nonVaultSignerTx.data,
    });
    await createProposal(env, 11, bob, badSignerMetaProposal);
    await approve(env, 11, admin);
    await approve(env, 11, bob);

    await expectMultisigError(
      execute(env, 11, stranger, badSignerMetaProposal),
      "AccountMismatch",
      6006,
    );
  });

  it("refuses execute of an approved proposal once it has expired", async () => {
    const [admin, bob] = env.members;
    const bobTokens = env.memberTokens(bob.publicKey);
    const transfer = treasuryTransfer(env, bobTokens, oneToken().muln(10));

    await createProposal(env, 12, bob, transfer, 3600);
    await approve(env, 12, admin);
    await approve(env, 12, bob);

    const now = await getTime(env.context);
    await timeTravel(env.context, now + BigInt(3601));

    const stranger = await createVerifiedStranger(env);
    await expectMultisigError(
      execute(env, 12, stranger, transfer),
      "Expired",
      6007,
    );
  });

  it("allows proposer or member to cancel and recover rent, and anyone to close after expiry", async () => {
    const [admin, bob] = env.members;
    const bobTokens = env.memberTokens(bob.publicKey);
    const transfer = treasuryTransfer(env, bobTokens, oneToken().muln(5));

    // 1. Proposer cancels an unexecuted proposal and recovers its rent
    await createProposal(env, 6, bob, transfer);
    const prop6Rent = await getLamports(env, env.proposal(6));
    const bobBefore6 = await getLamports(env, bob.publicKey);
    await cancel(env, 6, bob);
    const bobAfter6 = await getLamports(env, bob.publicKey);

    assert.isNull(
      await env.program.account.proposal.fetchNullable(env.proposal(6)),
      "Proposal account must be closed after cancel",
    );
    // bob paid the cancel tx fee (5000 lamports), so net gain is prop6Rent - fee
    assert.isTrue(
      bobAfter6 > bobBefore6,
      "Proposer must recover proposal rent on cancel",
    );
    assert.isTrue(
      bobBefore6 + prop6Rent - bobAfter6 <= BigInt(100_000),
      "Proposer should receive the full proposal rent minus tx fee",
    );

    // 2. Another member cancels bob's unexecuted proposal; rent returns to proposer (bob)
    await createProposal(env, 7, bob, transfer);
    const prop7Rent = await getLamports(env, env.proposal(7));
    const bobBefore7 = await getLamports(env, bob.publicKey);
    await cancel(env, 7, admin);
    const bobAfter7 = await getLamports(env, bob.publicKey);

    assert.isNull(
      await env.program.account.proposal.fetchNullable(env.proposal(7)),
      "Proposal account must be closed after member cancel",
    );
    assert.equal(
      (bobAfter7 - bobBefore7).toString(),
      prop7Rent.toString(),
      "Proposer must receive exact rent lamports when another member cancels",
    );

    // 3. Stranger CANNOT cancel an active proposal before expiry
    const stranger = await createVerifiedStranger(env);
    await createProposal(env, 8, bob, transfer, 3600);
    await expectMultisigError(
      cancel(env, 8, stranger),
      "CannotCancel",
      6008,
    );

    // 4. Stranger CAN close an expired proposal after expires_at; rent returns to proposer and treasury is untouched
    const prop8Rent = await getLamports(env, env.proposal(8));
    const bobBefore8 = await getLamports(env, bob.publicKey);
    const treasuryBefore8 = await tokenBalance(env.context, env.treasury);

    const now = await getTime(env.context);
    await timeTravel(env.context, now + BigInt(7200));

    await cancel(env, 8, stranger);
    const bobAfter8 = await getLamports(env, bob.publicKey);
    const treasuryAfter8 = await tokenBalance(env.context, env.treasury);

    assert.isNull(
      await env.program.account.proposal.fetchNullable(env.proposal(8)),
      "Expired proposal account must be closed by stranger",
    );
    assert.equal(
      (bobAfter8 - bobBefore8).toString(),
      prop8Rent.toString(),
      "Proposer must receive exact rent lamports when stranger closes expired proposal",
    );
    assert.equal(
      treasuryAfter8.toString(),
      treasuryBefore8.toString(),
      "Treasury funds must remain untouched when an unexecuted proposal expires",
    );

    // 5. Cannot cancel an already executed proposal (neither before nor after expiry)
    await createProposal(env, 9, bob, transfer, 3600);
    await approve(env, 9, admin);
    await approve(env, 9, bob);
    await execute(env, 9, stranger, transfer);

    await expectMultisigError(
      cancel(env, 9, bob),
      "AlreadyExecuted",
      6005,
    );

    const afterExecNow = await getTime(env.context);
    await timeTravel(env.context, afterExecNow + BigInt(7200));
    await expectMultisigError(
      cancel(env, 9, stranger),
      "AlreadyExecuted",
      6005,
    );
  });
});
