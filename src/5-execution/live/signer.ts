/**
 * Clé de signature du wallet dédié (bug du 08/12) : `Keypair.fromSecretKey` GARDE une référence au tableau reçu au lieu
 * de le copier. L'ancien code effaçait ce tableau (`secret.fill(0)`) juste après, ce qui effaçait aussi la clé du Keypair :
 * l'adresse restait juste, mais chaque transaction réelle partait avec une signature invalide (SignatureFailure) et les
 * validateurs la jetaient sans trace (7 achats du 08/12, 00h-02h, jamais inclus, aucun frais payé).
 * Désormais : copie avant effacement, puis contrôle (une signature de test doit se vérifier) — sinon le bot refuse de démarrer.
 */
import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';

/** true si `signer` produit une signature que son adresse publique vérifie. Pure (aucun réseau). */
export function signerWorks(signer: Keypair): boolean {
  const tx = new Transaction({ feePayer: signer.publicKey, recentBlockhash: PublicKey.default.toBase58() });
  tx.add(SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: signer.publicKey, lamports: 0 }));
  tx.sign(signer);
  return tx.verifySignatures();
}

/** Clé depuis le contenu JSON du fichier (tableau de 64 octets) ; efface la copie de travail ; lève une erreur si la signature ne tient pas. */
export function loadSigner(json: string): Keypair {
  const bytes = Uint8Array.from(JSON.parse(json) as number[]);
  const signer = Keypair.fromSecretKey(Uint8Array.from(bytes)); // copie : le Keypair garde sa propre clé
  bytes.fill(0);
  if (!signerWorks(signer)) throw new Error('clé du wallet : la signature de contrôle ne se vérifie pas (fichier de clé ou chargement défectueux)');
  return signer;
}
