import { AbilityStage, Want } from '@kit.AbilityKit';

/**
 * AbilityStage：应用级入口。
 * 这里只做最小化初始化；后台守护 BleDaemon 是一个常驻对象，由 MainAbility 拉起。
 */
export default class MyAbilityStage extends AbilityStage {
  onCreate(): void {
    // 全局初始化预留（凭据、日志目录等）
  }

  onAcceptWant(want: Want): string {
    return '';
  }
}
