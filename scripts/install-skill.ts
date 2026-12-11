import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

export function installSkill(skill: string) {
  const target = path.join(skill, 'SKILL.md');
  mkdirSync(skill, { recursive: true, mode: 0o700 });
  const bundled = readFileSync(new URL('../skills/research-orchestration/SKILL.md', import.meta.url));
  if (!existsSync(target)) writeFileSync(target, bundled, { flag: 'wx', mode: 0o600 });
  else {
    const current = readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
    if (current !== bundled.toString().replace(/\r\n/g, '\n')) {
      // 只升级与已发布版本完全一致的 Skill。
      const bundledVersions = [
        '04709087944cfc732fe59042a27dc4a7b9689fbe4889ed4ca0a5d0a2a17c4153',
        'b2e2f8c9ff4381b49217a96c64013f47592f75639e0353e9701930e32e8d2d15',
        '75630a0308015e707a327293db1be9f20256b6374eb0ac23d2df09ebbd8bf00f',
        '1f651c41037058c59b76746fe36ab1afe66c0304f37d2688107d6676ea09bc0a',
        '11bbd4a7c12960bc106c9e36cee5564df4d30f6f8653c106f462d845f3eaac40',
        '0bb3f63d745639b832ef9fe8e154244e5d753ae603f054aacaffc81093a8a887',
        'cd90e941a21d20c2f6dd3e886f997f13fec4c8be2e9456a010acf5d9943a32c9',
        'd03b692fe1b5b66976016cf7a4b0a4184449e7d45bf1b943b6d8a7a56a777f3f',
        '09bf913f95cc5e27193715a56d60c843ce80782269bee5c616a0a3d669c79316',
        '4c3517f39dc0123dc416a5df63b3c85e0fad03f519fe1c1140fa93f23cfb7ec2',
        '10963d8c7d83af7d03fc0f3cf43b3f4b52b0bb6c70e6007bd37568dfccfb609c',
        'fb2db4b4f2e6db0e64f78c1fd39819b73111d07b54c68a4123b89be8b9d071ae',
        'b11dbf849b0695bf618586eba8551c619e40b5b9ac733c544858c7fdf6354e2a',
        'd20b3019ff307a0e4e53c377c851da9f3ef0ee01ade0592782bc97cc7b64b3a6',
        '45db47dba16e3bd6ef5e50afe44d457f2ffcceb1816e7ee8c6feb1383d0f8983',
        '9dbf35b33c813b40d68551204b36c3915c1928a9691e023aabe1832599883b9c',
      ];
      if (!bundledVersions.includes(createHash('sha256').update(current).digest('hex')))
        throw Error('项目已有自定义 Skill，已保留；请手动合并');
      const temporary = target + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(temporary, bundled, { flag: 'wx', mode: 0o600 });
        renameSync(temporary, target);
      } finally { rmSync(temporary, { force: true }); }
    }
  }
}
