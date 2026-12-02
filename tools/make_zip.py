r"""make_zip.py - 打发布包（供 package.bat 调用）

为什么中文文件名全在这个脚本里、而不在 .bat 里：
  .bat 一旦含中文，换个代码页（936 / 65001）就会拆坏字节，
  cmd 解析阶段就可能失败。所以 bat 只负责"跑 python"，
  所有中文路径都在 Python 里处理。

为什么不用 Compress-Archive：
  它不保证给中文文件名设置 UTF-8 标志位（zip 规范 general purpose
  bit 11），部分解压工具会因此把「周表工坊.exe」解成乱码。
  Python 的 zipfile 会正确设置。

做的事：
  1. 把 dist\WeeklyScheduleStudio.exe 复制成 dist\release\周表工坊.exe
  2. 把使用说明.txt 规整成 UTF-8 with BOM
  3. 打 zip，并回读校验文件名与标志位

用法：
  python make_zip.py <repo_root>
"""
import os
import sys
import shutil
import zipfile

EXE_SRC = 'WeeklyScheduleStudio.exe'      # build.bat 产物
EXE_NAME = '周表工坊.exe'                  # 给最终用户看的名字
README = '使用说明.txt'
ZIP_NAME = '周表工坊-v1.0.zip'


def force_bom(path):
    """转成 UTF-8 with BOM。无 BOM 时记事本在部分环境会按 ANSI 猜，中文变乱码。"""
    with open(path, 'r', encoding='utf-8') as f:
        text = f.read()
    with open(path, 'w', encoding='utf-8-sig', newline='') as f:
        f.write(text)


def main():
    if len(sys.argv) != 2:
        print('usage: python make_zip.py <repo_root>')
        return 2

    root = sys.argv[1]
    dist = os.path.join(root, 'dist')
    rel = os.path.join(dist, 'release')
    exe_src = os.path.join(dist, EXE_SRC)
    readme_src = os.path.join(rel, README)
    out_zip = os.path.join(dist, ZIP_NAME)

    if not os.path.isfile(exe_src):
        print(f'ERROR: {exe_src} not found. Run build.bat first.')
        return 1
    if not os.path.isfile(readme_src):
        print(f'ERROR: {readme_src} not found.')
        return 1

    os.makedirs(rel, exist_ok=True)

    exe_dst = os.path.join(rel, EXE_NAME)
    shutil.copyfile(exe_src, exe_dst)
    print(f'  copied -> release\\{EXE_NAME}  {os.path.getsize(exe_dst):,} bytes')

    force_bom(readme_src)
    with open(readme_src, 'rb') as f:
        head = f.read(3)
    if head != b'\xef\xbb\xbf':
        print('ERROR: readme BOM not applied')
        return 1
    print(f'  readme UTF-8 BOM ok  {os.path.getsize(readme_src):,} bytes')

    if os.path.exists(out_zip):
        os.remove(out_zip)
    with zipfile.ZipFile(out_zip, 'w', zipfile.ZIP_DEFLATED) as z:
        z.write(readme_src, README)      # 说明在前，解压后先看到怎么用
        z.write(exe_dst, EXE_NAME)

    # 回读校验
    ok = True
    with zipfile.ZipFile(out_zip) as z:
        infos = z.infolist()
        for i in infos:
            utf8 = bool(i.flag_bits & 0x800)
            print(f'  entry {i.filename}  {i.file_size:,} bytes  utf8={utf8}')
            if not utf8:
                ok = False
        names = [i.filename for i in infos]
        if names != [README, EXE_NAME]:
            print(f'ERROR: unexpected entries {names}')
            ok = False
    if not ok:
        print('ERROR: zip verification failed')
        return 1

    print(f'  zip -> dist\\{ZIP_NAME}  {os.path.getsize(out_zip):,} bytes')
    return 0


if __name__ == '__main__':
    sys.exit(main())