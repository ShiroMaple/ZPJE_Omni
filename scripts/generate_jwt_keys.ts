import { generateKeyPairSync } from 'node:crypto';

function formatSingleLinePem(pem: string): string {
  return pem.trim().replace(/\r?\n/g, '\\n');
}

function main(): void {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: {
      type: 'spki',
      format: 'pem',
    },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem',
    },
  });

  console.log('# 请将以下两行环境变量添加到 .env（切勿提交至 Git 仓库）');
  console.log(`JWT_PRIVATE_KEY="${formatSingleLinePem(privateKey)}"`);
  console.log(`JWT_PUBLIC_KEY="${formatSingleLinePem(publicKey)}"`);
}

main();
