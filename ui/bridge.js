'use strict';

// 界面与 Tauri 后台之间唯一的接口：window.launcher。
(function () {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;

  async function call(command, args) {
    try {
      return await invoke(command, args);
    } catch (error) {
      // 426：服务端要求更新启动器，界面弹出更新窗口。
      if (error?.status === 426) window.dispatchEvent(new Event('launcher-outdated'));
      throw Object.assign(new Error(error?.message ?? String(error)), { status: error?.status ?? null });
    }
  }
  // 无返回值的操作在成功时返回 true，便于界面判断。
  const act = (command, args) => call(command, args).then((value) => value ?? true);

  // 主进程事件：元组负载展开为多个参数。
  const subscribe = (name) => (callback) => {
    const stop = listen(name, (event) => {
      if (Array.isArray(event.payload)) callback(...event.payload);
      else callback(event.payload);
    });
    return () => stop.then((unlisten) => unlisten());
  };

  window.launcher = {
    state: () => call('get_state'),
    updateSettings: (patch) => call('update_settings', { patch }),
    chooseInstallRoot: () => call('choose_install_root'),
    openDataFolder: () => act('open_data_folder'),
    game: {
      install: (gameId) => act('game_install', { gameId }),
      pause: (gameId) => act('game_pause', { gameId }),
      repair: (gameId) => act('game_repair', { gameId }),
      uninstall: (gameId) => call('game_uninstall', { gameId }),
      launch: (gameId, join = null) => act('game_launch', { gameId, join }),
      openFolder: (gameId) => act('game_open_folder', { gameId }),
      // 选择已有的游戏文件夹（别人发来的、装在其他位置的）；取消选择时返回 null，否则返回实际使用的目录。
      locate: (gameId) => call('game_locate', { gameId }),
      checkUpdates: () => call('game_check_updates'),
    },
    // 网络检测：{ ok, connected, summary, items: [{ name, status: ok|warn|fail, detail }], hints, report }。
    netCheck: () => call('net_check'),
    lobby: (method, path, body) => call('lobby', { method, path, body: body ?? null }),
    account: {
      create: () => call('account_create'),
      login: (secret) => call('account_login', { secret }),
      me: () => call('account_me'),
      secret: () => call('account_secret'),
      logout: () => act('account_logout'),
    },
    window: {
      minimize: () => act('window_minimize'),
      close: () => act('window_close'),
    },
    // 启动器自更新：check 返回 { version, currentVersion, notes, date, portable } 或 null。
    launcherUpdate: {
      check: () => call('launcher_check_update'),
      install: () => act('launcher_install_update'),
    },
    // 云存档（进阶功能）：check 返回 { status, local, cloud }，见 src-tauri/src/lib.rs cloud_save_check。
    cloudSave: {
      check: (gameId) => call('cloud_save_check', { gameId }),
      resolve: (gameId, choice, cloudFingerprint) => call('cloud_save_resolve', { gameId, choice, cloudFingerprint }),
      upload: (gameId) => call('cloud_save_upload', { gameId }),
      overview: () => call('cloud_save_overview'),
      remove: (gameId) => act('cloud_save_delete', { gameId }),
      openFolder: (gameId) => act('cloud_save_open_folder', { gameId }),
      openBackups: () => act('cloud_save_open_backups'),
    },
    onGameState: subscribe('game-state'),
    onGameRunning: subscribe('game-running'),
    onDeepLink: subscribe('deeplink'),
    // 服务端游戏目录有变化（开发者发布了新游戏、公告或图片）。
    onCatalog: subscribe('catalog'),
    onLauncherUpdateProgress: subscribe('launcher-update-progress'),
    // 每分钟一次的各游戏在线人数（GET /v1/game-status 的结果）。
    onGameStatus: subscribe('game-status'),
    // 自动上传存档（游戏请求或退出后）的结果：(gameId, { status: uploaded | unchanged | conflict | throttled | error, label, trigger, at, … })。
    onCloudSave: subscribe('cloud-save'),
  };
})();
