import importlib.util
import multiprocessing
import os
from pathlib import Path
import tempfile
import unittest
import shutil

spec = importlib.util.spec_from_file_location('mailbox_helper', Path(__file__).with_name('provision-mailbox.py'))
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


@unittest.skipUnless(shutil.which('postmap') and Path('/usr/sbin/postmap').is_file(), 'requires Postfix postmap')
class MailboxTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.mail = self.root / 'mail'
        self.mail.mkdir()
        self.maps = self.root / 'mailboxes'
        self.maps.write_text('# existing comment\nmanual@example.invalid manual/\n')
        self.aliases = self.root / 'aliases'
        self.aliases.write_text('# existing alias\nmanual-team@example.invalid unrelated@example.invalid\n')
        self.address = 'member@example.invalid'
        self.key = '12345678-1234-1234-1234-000000000001'
        self.fail_compile = False
        self.args = dict(domain='example.invalid', state_dir=self.root / 'owners', mail_root=self.mail,
                         maps=self.maps, aliases=self.aliases, uid=os.getuid(), gid=os.getgid(), command=self.command)
        for path in (self.maps, self.aliases):
            self.command(['/usr/sbin/postmap', 'hash:' + str(path)])

    def command(self, args, allow_missing=False):
        if args[0].endswith('/postmap'):
            if self.fail_compile and '-q' not in args:
                raise helper.Conflict('injected postmap interruption')
            return helper.run(args, allow_missing=allow_missing)
        if args[0].endswith('/doveadm'):
            return {'home': str(self.mail / args[-1]), 'uid': str(os.getuid()), 'gid': str(os.getgid())}[args[3]]
        if args == ['/usr/bin/systemctl', 'reload', 'postfix']:
            return ''
        if args[0].endswith('/mysql'):
            return 'synced@example.invalid\tfrom-sync@example.invalid'
        raise AssertionError(args)

    def lookup(self, path, address):
        return helper.query(path, address, self.command)

    def test_interruption_and_repeated_execution(self):
        before = self.maps.read_text()
        self.fail_compile = True
        with self.assertRaises(helper.Conflict):
            helper.provision(self.address, self.key, **self.args)
        self.assertEqual(self.maps.read_text(), before)
        self.assertEqual(self.lookup(self.maps, 'manual@example.invalid'), 'manual/')
        self.assertEqual(self.lookup(self.maps, self.address), '')
        self.fail_compile = False
        payload = self.mail / self.address / 'new' / 'synthetic-message'
        payload.write_text('test content')
        for _ in range(2):
            helper.provision(self.address, self.key, **self.args)
        self.assertEqual(self.maps.read_text().count(self.address + '    '), 1)
        self.assertEqual(self.lookup(self.maps, self.address), self.address + '/')
        self.assertEqual(payload.read_text(), 'test content')
        with self.assertRaises(helper.OwnershipConflict):
            helper.provision(self.address, self.key[:-1] + '2', **self.args)

    def test_unmarked_mailbox_requires_recorded_operator_adoption(self):
        (self.mail / self.address).mkdir()
        with self.assertRaises(helper.OwnershipConflict):
            helper.provision(self.address, self.key, **self.args)
        helper.provision(self.address, self.key, adopt=True, **self.args)
        self.assertNotIn(self.address, self.maps.read_text())
        helper.provision(self.address, self.key, **self.args)
        self.assertIn(self.address, self.maps.read_text())

    def test_foreign_alias_or_redirected_directory_is_preserved(self):
        helper.change_alias(self.address, ['other@example.invalid'], **self.args)
        with self.assertRaises(helper.Conflict):
            helper.provision(self.address, self.key, **self.args)
        self.assertFalse((self.mail / self.address).exists())
        helper.change_alias(self.address, [], **self.args)
        target = self.root / 'existing'
        target.mkdir()
        (self.mail / self.address).symlink_to(target)
        with self.assertRaises(helper.OwnershipConflict):
            helper.provision(self.address, self.key, adopt=True, **self.args)
        self.assertEqual(list(target.iterdir()), [])

    def test_exact_alias_removal_preserves_other_routes_and_continuations(self):
        self.aliases.write_text('team@example.invalid first@example.invalid,\n# keep that comment\n\n second@example.invalid\n'
                                'teams@example.invalid keep@example.invalid,\n next@example.invalid\n')
        helper.change_alias('team@example.invalid', [], **self.args)
        self.assertEqual(self.aliases.read_text(), '# keep that comment\n\nteams@example.invalid keep@example.invalid,\n next@example.invalid\n')
        self.assertEqual(self.lookup(self.aliases, 'team@example.invalid'), '')
        self.assertEqual(self.lookup(self.aliases, 'teams@example.invalid'), 'keep@example.invalid, next@example.invalid')

    def test_independent_processes_create_repair_delete_and_update_aliases(self):
        helper.provision(self.address, self.key, **self.args)
        payload = self.mail / self.address / 'new' / 'existing-mail'
        payload.write_text('preserve this')
        current = 'repair@example.invalid'
        current_key = self.key[:-1] + '2'
        helper.provision(current, current_key, **self.args)
        self.maps.write_text(helper.updated_entry(self.maps.read_text(), current, None))
        self.command(['/usr/sbin/postmap', 'hash:' + str(self.maps)])

        def repair_being_retired():
            try:
                helper.change_mailbox('repair', self.address, self.address, self.key, **self.args)
            except helper.OwnershipConflict:
                # A repair queued behind retirement must leave the route absent.
                pass

        other = 'member-extra@example.invalid'
        caller = multiprocessing.get_context('fork')
        start = caller.Event()
        operations = [
            lambda: helper.provision(other, self.key[:-1] + '3', **self.args),
            lambda: helper.change_mailbox('repair', current, current, current_key, **self.args),
            lambda: helper.change_mailbox('delete', self.address, self.address, self.key, **self.args),
            repair_being_retired,
            lambda: helper.change_alias('team@example.invalid', ['team-owner@example.invalid'], **self.args),
            lambda: helper.sync_aliases('sample_db', **self.args),
        ]

        def run(operation):
            if not start.wait(5):
                raise TimeoutError('concurrent fixture did not start')
            operation()

        processes = [caller.Process(target=run, args=(operation,)) for operation in operations]
        try:
            for process in processes:
                process.start()
            start.set()
            for process in processes:
                process.join(15)
                self.assertEqual(process.exitcode, 0)
        finally:
            for process in processes:
                if process.is_alive():
                    process.terminate()
                    process.join()
        self.assertEqual(self.lookup(self.maps, self.address), '')
        self.assertEqual(self.lookup(self.maps, current), current + '/')
        self.assertEqual(self.lookup(self.maps, other), other + '/')
        self.assertEqual(self.lookup(self.maps, 'manual@example.invalid'), 'manual/')
        self.assertEqual(self.lookup(self.aliases, 'team@example.invalid'), 'team-owner@example.invalid')
        self.assertEqual(self.lookup(self.aliases, 'synced@example.invalid'), 'from-sync@example.invalid')
        self.assertEqual(self.lookup(self.aliases, 'manual-team@example.invalid'), 'unrelated@example.invalid')
        self.assertFalse(payload.exists())
        archived = self.mail / '.owtranet-retired' / (self.address + '-' + self.key) / 'new' / 'existing-mail'
        self.assertEqual(archived.read_text(), 'preserve this')
        helper.change_mailbox('delete', self.address, self.address, self.key, **self.args)
        self.assertEqual(archived.read_text(), 'preserve this')
        with self.assertRaises(helper.OwnershipConflict):
            helper.provision(self.address, self.key, **self.args)


if __name__ == '__main__':
    unittest.main()
