#!/usr/bin/env python3
"""Offline installer regression tests. All writes go to temporary homes."""
import hashlib
import io
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
ASSET = 'agent-browser-browse-darwin-arm64.tar.gz'

class Installers(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='slingring-install-test-')
        self.base = Path(self.temp.name)
        self.bin = self.base / 'bin'; self.bin.mkdir()
        self.fixtures = self.base / 'fixtures'; self.fixtures.mkdir()
        self.home = self.base / 'home'; self.home.mkdir()
        self.state = self.home / 'state'
        self.env = {**os.environ, 'HOME':str(self.home), 'SLINGRING_HOME':str(self.state),
            'PATH':str(self.bin)+':/usr/bin:/bin:/usr/sbin:/sbin', 'FIXTURES':str(self.fixtures),
            'CLI_NO_LAUNCH':'1', 'CLI_INSTALL_DIR':str(self.home/'install'), 'EVENT_LOG':str(self.base/'events')}
        self.stub('uname', 'case "$1" in -s) echo Darwin;; -m) echo arm64;; esac')
        self.stub('codesign', '''case "$1" in
 --display) printf 'Identifier=com.amxv.slingring.fixture\\nSignature=adhoc\\n';;
 *) exit 0;;
esac''')
        self.stub('lipo', 'echo arm64')
        self.stub('curl', '''url=; output=
while [ "$#" -gt 0 ]; do
 case "$1" in -o|--output) output=$2; shift 2;; https://*) url=$1; shift;; *) shift;; esac
done
echo "$url" >> "$FIXTURES/urls"
[ -n "$output" ] && cp "$FIXTURES/${url##*/}" "$output"''')
    def tearDown(self): self.temp.cleanup()
    def stub(self, name, body):
        path=self.bin/name;path.write_text('#!/bin/sh\nset -eu\n'+body+'\n');path.chmod(0o755)
    def archive(self, path, entries):
        with tarfile.open(path,'w:gz') as tar:
            for name,body,mode in entries:
                value=body.encode();info=tarfile.TarInfo(name);info.size=len(value);info.mode=mode
                tar.addfile(info,io.BytesIO(value))
    def browser_fixture(self, bad_hash=False, malicious=False, guarded=True):
        path=self.fixtures/ASSET
        binary = '#!/bin/sh\n'
        if guarded:
            binary += 'if [ "$1" = "--owned-launch-protocol" ]; then echo owned-launch-v1; exit 0; fi\n'
        binary += 'echo "agent-browser 0.45.0"\n'
        entries=[('./agent-browser-browse-native',binary,0o755),
                 ('./UPSTREAM_VERSION','0.45.0\n',0o644),('./LICENSE.upstream','test fixture',0o644)]
        if malicious: entries.append(('../escaped','bad',0o644))
        self.archive(path,entries)
        digest='0'*64 if bad_hash else hashlib.sha256(path.read_bytes()).hexdigest()
        (self.fixtures/'SHA256SUMS').write_text(f'{digest}  {ASSET}\n')
    def run_browser(self):
        return subprocess.run(['/bin/sh',str(ROOT/'scripts/install-browser.sh'),str(self.state)],env=self.env,capture_output=True,text=True,timeout=15)
    def test_browser_install_is_self_contained_and_repeatable(self):
        self.browser_fixture()
        result=self.run_browser();self.assertEqual(result.returncode,0,result.stderr)
        wrapper=self.state/'browser/agent-browser-browse'
        self.assertTrue(wrapper.is_file())
        self.assertIn('AGENT_BROWSER_NAMESPACE=slingring',wrapper.read_text())
        first=wrapper.stat().st_mtime_ns
        result=self.run_browser();self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual((self.state/'browser/0.45.0-1/UPSTREAM_VERSION').read_text().strip(),'0.45.0')
        self.assertIn('/0.45.0-1/agent-browser-browse-native',wrapper.read_text())
        for url in (self.fixtures/'urls').read_text().split():
            self.assertTrue(url.startswith('https://github.com/amxv/agent-browser-browse/releases/download/v0.45.0-1/'),url)
        self.assertGreaterEqual(wrapper.stat().st_mtime_ns,first)
    def test_helper_without_launch_protocol_preserves_original_install(self):
        self.browser_fixture(guarded=False)
        wrapper=self.state/'browser/agent-browser-browse'
        previous=self.state/'browser/0.41.1/agent-browser-browse-native'
        previous.parent.mkdir(parents=True)
        previous.write_text('previous helper')
        wrapper.write_text('original')
        result=self.run_browser()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('owned-launch protocol verification failed', result.stderr)
        self.assertEqual(wrapper.read_text(), 'original')
        self.assertEqual(previous.read_text(), 'previous helper')
        self.assertFalse((self.state/'browser/0.45.0-1').exists())
    def test_bad_browser_checksum_preserves_existing_wrapper(self):
        self.browser_fixture(bad_hash=True)
        wrapper=self.state/'browser/agent-browser-browse';wrapper.parent.mkdir(parents=True);wrapper.write_text('original')
        result=self.run_browser();self.assertNotEqual(result.returncode,0)
        self.assertIn('checksum mismatch',result.stderr)
        self.assertEqual(wrapper.read_text(),'original')
        self.assertFalse((self.state/'browser/0.45.0-1').exists())
    def test_archive_traversal_is_rejected_before_extraction(self):
        self.browser_fixture(malicious=True)
        result=self.run_browser();self.assertNotEqual(result.returncode,0)
        self.assertIn('Unexpected browser archive member',result.stderr)
        self.assertFalse(any(self.base.rglob('escaped')))
    def test_intel_is_rejected_without_partial_install(self):
        self.stub('uname','case "$1" in -s) echo Darwin;; -m) echo x86_64;; esac')
        result=self.run_browser();self.assertNotEqual(result.returncode,0)
        self.assertIn('Apple Silicon',result.stderr)
        self.assertFalse((self.state/'browser').exists())
    # The main installer. Fixtures stand in for the CLI, the app, codesign and the chip check.
    CLI=r'''#!/bin/sh
set -eu
log() { echo "$*" >> "$EVENT_LOG"; }
case "$1" in
 --version) echo 'slingring VERSION';;
 status) echo '{"running":'"$(cat "$FIXTURES/running" 2>/dev/null || echo false)"',"active_tasks":'"$(cat "$FIXTURES/active" 2>/dev/null || echo 0)"'}';;
 *) log "VERSION $*";;
esac
'''
    APP=r'''#!/bin/sh
set -eu
case "$1" in
 --check) [ -x "$(dirname "$0")/../Helpers/slingring" ];;
 --login-item-status) echo '{"enabled":x,"state":"'"$(cat "$FIXTURES/login-item" 2>/dev/null || echo not_registered)"'"}';;
 *) echo "app VERSION $1" >> "$EVENT_LOG";;
esac
'''
    PLIST='<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.amxv.slingring.menubar</string></dict></plist>'

    def main_fixture(self, version='0.8.2', signed=True):
        if shutil.which('plutil') is None: self.skipTest('the Mac installer needs macOS')
        self.stub('sysctl','echo 1')
        self.stub('gh','exit 1')
        # A bundle counts as signed when its app file says so. Moving it onto a "broken" path fails.
        self.stub('codesign',r'''for last; do :; done
case "$last" in *.app) app=$last;; *) app=${last%/Contents/*};; esac
[ ! -e "$FIXTURES/broken" ] || case "$app" in "$HOME/Applications/"*) exit 1;; esac
if [ "$1" = -d ]; then
 ! grep -q '^# release$' "$app/Contents/MacOS/slingring-menubar" || echo 'designated => release'; exit 0
fi
case "$*" in *-R=*) grep -q '^# release$' "$app/Contents/MacOS/slingring-menubar";; esac''')
        asset='slingring_darwin_arm64.tar.gz'
        mark='# release\n' if signed else ''
        self.archive(self.fixtures/asset,[
            ('Slingring.app/Contents/Info.plist',self.PLIST,0o644),
            ('Slingring.app/Contents/MacOS/slingring-menubar',self.APP.replace('VERSION',version)+mark,0o755),
            ('Slingring.app/Contents/Helpers/slingring',self.CLI.replace('VERSION',version),0o755),
            ('LICENSE','fixture',0o644)])
        (self.fixtures/(asset+'.sha256')).write_text(hashlib.sha256((self.fixtures/asset).read_bytes()).hexdigest()+'\n')
        self.env['CLI_VERSION']=version
        self.app=self.home/'Applications/Slingring.app'
        self.link=self.home/'install/slingring'
    def legacy(self):
        """An install from before 0.8.2: the CLI and the app side by side."""
        self.link.parent.mkdir()
        self.link.write_text(self.CLI.replace('VERSION','0.8.1'));self.link.chmod(0o755)
        exe=self.link.parent/'Slingring.app/Contents/MacOS/slingring-menubar';exe.parent.mkdir(parents=True)
        exe.write_text(self.APP.replace('VERSION','0.8.1'));exe.chmod(0o755)
        (exe.parents[1]/'Info.plist').write_text(self.PLIST)
        self.env['CLI_UPGRADE_TARGET']=str(self.link)
    def run_main(self, action='upgrade'):
        return subprocess.run(['/bin/sh',str(ROOT/'docs/public/install.sh'),action],
            env=self.env,capture_output=True,text=True,timeout=30)
    def events(self):
        path=self.base/'events'
        return path.read_text().splitlines() if path.exists() else []
    def assert_moved(self, version):
        self.assertEqual(os.readlink(self.link),str(self.app/'Contents/Helpers/slingring'))
        self.assertIn(version,subprocess.run([str(self.link),'--version'],env=self.env,capture_output=True,text=True).stdout)
        self.assertEqual(sorted(p.name for p in self.link.parent.iterdir()),['slingring'])
        self.assertEqual([p.name for p in self.app.parent.iterdir()],['Slingring.app'])

    def test_fresh_install_puts_the_app_in_applications_and_links_the_cli(self):
        self.main_fixture()
        result=self.run_main('install');self.assertEqual(result.returncode,0,result.stderr)
        self.assert_moved('0.8.2')
        self.assertEqual(self.events(),['0.8.2 browser install','0.8.2 login setup'])
        self.assertIn('Chrome Profile',result.stdout)
        self.assertIn("Use 'slingring upgrade'",self.run_main('install').stderr)

    def test_upgrade_moves_an_old_install_and_its_login_item(self):
        self.main_fixture();self.legacy()
        (self.fixtures/'login-item').write_text('enabled')
        self.state.mkdir();saved='{"menu_bar":true,"service":false}'
        (self.state/'login-preferences.json').write_text(saved)
        result=self.run_main();self.assertEqual(result.returncode,0,result.stderr)
        self.assert_moved('0.8.2')
        self.assertEqual(self.events(),['0.8.2 browser install','app 0.8.1 --login-item-off',
            'app 0.8.2 --login-item-on','0.8.2 login setup --upgrade'])
        self.assertEqual((self.state/'login-preferences.json').read_text(),saved)
        # The next update starts from the new place.
        self.main_fixture('0.8.3');self.env['CLI_UPGRADE_TARGET']=str(self.app/'Contents/Helpers/slingring')
        result=self.run_main();self.assertEqual(result.returncode,0,result.stderr)
        self.assert_moved('0.8.3')
        # Run by hand, without a target, it finds the app through the link.
        self.main_fixture('0.8.4');del self.env['CLI_UPGRADE_TARGET']
        result=self.run_main();self.assertEqual(result.returncode,0,result.stderr)
        self.assert_moved('0.8.4')

    def test_move_keeps_a_login_item_off_or_denied(self):
        for state,expected in (('not_registered',[]),('requires_approval',['0.8.2 login menu-bar off'])):
            with self.subTest(state=state):
                self.main_fixture();self.legacy()
                (self.fixtures/'login-item').write_text(state)
                result=self.run_main();self.assertEqual(result.returncode,0,result.stderr)
                self.assertEqual(self.events(),['0.8.2 browser install',*expected,'0.8.2 login setup --upgrade'])
                shutil.rmtree(self.home/'install');shutil.rmtree(self.home/'Applications');(self.base/'events').unlink()

    def test_upgrade_restarts_a_running_service_through_the_new_cli(self):
        self.main_fixture();self.legacy();(self.fixtures/'running').write_text('true')
        result=self.run_main();self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(self.events(),['0.8.2 browser install','0.8.1 service stop',
            '0.8.2 login setup --upgrade','0.8.2 service start'])

    def assert_old_install_untouched(self, result, message):
        self.assertNotEqual(result.returncode,0,result.stdout)
        self.assertIn(message,result.stderr)
        self.assertFalse(self.link.is_symlink())
        self.assertIn('0.8.1',self.link.read_text())
        self.assertTrue((self.link.parent/'Slingring.app/Contents/MacOS/slingring-menubar').is_file())
        self.assertEqual(sorted(p.name for p in self.link.parent.iterdir()),['Slingring.app','slingring'])
        self.assertFalse(self.app.exists())

    def test_refused_and_failed_upgrades_keep_the_old_install(self):
        self.main_fixture(signed=False);self.legacy()
        self.assert_old_install_untouched(self.run_main(),"not signed with Slingring's release certificate")
        self.main_fixture();(self.fixtures/'active').write_text('1')
        self.assert_old_install_untouched(self.run_main(),'A task is active')
        (self.fixtures/'active').unlink()
        sums=self.fixtures/'slingring_darwin_arm64.tar.gz.sha256';sums.write_text('0'*64+'\n')
        self.assert_old_install_untouched(self.run_main(),'Checksum mismatch')
        # The swap itself fails: the app, the CLI, the login item and the service all come back.
        self.main_fixture();(self.fixtures/'broken').write_text('')
        (self.fixtures/'login-item').write_text('enabled');(self.fixtures/'running').write_text('true')
        (self.base/'events').unlink()
        self.assert_old_install_untouched(self.run_main(),'restored the previous version')
        self.assertEqual(self.events(),['0.8.2 browser install','0.8.1 service stop','app 0.8.1 --login-item-off',
            'app 0.8.1 --login-item-on','0.8.1 service start'])

    def test_intel_macs_are_refused(self):
        self.main_fixture();self.stub('sysctl','exit 1')
        result=self.run_main('install');self.assertNotEqual(result.returncode,0)
        self.assertIn('Apple Silicon',result.stderr)
        self.assertFalse(self.app.exists())

    def test_upgrade_waits_for_old_daemon_to_exit_before_replacing_its_executable(self):
        compiler=shutil.which('cc')
        self.main_fixture();self.legacy()
        if compiler is None: self.skipTest('Apple command-line tools are required for this macOS lifecycle test')
        source=self.base/'daemon-fixture.c'
        source.write_text(r'''
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  const char *root = getenv("FIXTURE_DAEMON_DIR");
  if (!root) return 2;
  char started[2048], stop[2048], finished[2048];
  snprintf(started, sizeof started, "%s/started", root);
  snprintf(stop, sizeof stop, "%s/stop", root);
  snprintf(finished, sizeof finished, "%s/finished", root);
  if (!strcmp(argv[1], "daemon")) {
    FILE *f = fopen(started, "w"); if (!f) return 2; fclose(f);
    while (access(stop, F_OK)) usleep(20000);
    usleep(800000); // Simulate shutdown continuing after the socket is gone.
    f = fopen(finished, "w"); if (!f) return 2; fclose(f);
    return 0;
  }
  if (!strcmp(argv[1], "status")) {
    puts("{\"running\":true,\"active_tasks\":0}");
    return 0;
  }
  if (!strcmp(argv[1], "service") && argc > 2 && !strcmp(argv[2], "stop")) {
    FILE *f = fopen(stop, "w"); if (!f) return 2; fclose(f);
    return 0;
  }
  if (!strcmp(argv[1], "--version")) { puts("slingring 0.8.1"); return 0; }
  return 2;
}
''')
        subprocess.run([compiler,'-Wall','-Werror',str(source),'-o',str(self.link)],check=True,capture_output=True)
        env={**self.env,'FIXTURE_DAEMON_DIR':str(self.base)}
        daemon=subprocess.Popen([str(self.link),'daemon'],env=env)
        try:
            for _ in range(100):
                if (self.base/'started').exists(): break
                time.sleep(0.01)
            self.assertTrue((self.base/'started').exists())
            self.env=env
            begin=time.monotonic()
            result=self.run_main()
            elapsed=time.monotonic()-begin
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertTrue((self.base/'finished').exists(),'installer replaced signed CLI before old daemon fully exited')
            self.assertGreater(elapsed,0.7)
            self.assert_moved('0.8.2')
        finally:
            if daemon.poll() is None: daemon.kill()
            daemon.wait(timeout=5)


if __name__=='__main__':unittest.main()
