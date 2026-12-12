import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:tennis_reservation/installation_identity.dart';

class MemoryStorage implements IdentityStorage {
  String? value;
  int writes = 0;
  bool failRead = false;
  bool failWrite = false;
  bool commitThenFail = false;
  @override
  Future<String?> read() async {
    if (failRead) throw StateError('private storage error');
    return value;
  }

  @override
  Future<void> write(String next) async {
    writes++;
    if (failWrite) throw StateError('private storage error');
    value = next;
    if (commitThenFail) throw StateError('private storage error');
  }
}

void main() {
  test('generates one persistent ID and a canonical 32-byte secret', () async {
    final storage = MemoryStorage();
    var calls = 0;
    final repo = InstallationIdentityRepository(
      storage,
      randomBytes: (n) {
        calls++;
        return List.generate(n, (i) => i);
      },
    );
    final first = await repo.getOrCreate();
    final second = await repo.getOrCreate();
    expect(base64Url.decode(base64Url.normalize(first.secret)), hasLength(32));
    expect(first.secret, hasLength(43));
    expect(base64Url.decode(base64Url.normalize(first.id)), hasLength(16));
    expect(second.id, first.id);
    expect(second.secret, first.secret);
    expect(calls, 2);
    expect(storage.writes, 1);
  });

  test('concurrent instances serialize creation', () async {
    final storage = MemoryStorage();
    var generated = 0;
    List<int> random(int n) {
      generated++;
      return List.filled(n, generated);
    }

    final first = InstallationIdentityRepository(storage, randomBytes: random);
    final second = InstallationIdentityRepository(storage, randomBytes: random);
    final results = await Future.wait([
      first.getOrCreate(),
      second.getOrCreate(),
    ]);
    expect(results[0].id, results[1].id);
    expect(results[0].secret, results[1].secret);
    expect(storage.writes, 1);
  });

  test('storage read and write failures fail closed and can retry', () async {
    final storage = MemoryStorage()..failRead = true;
    final repo = InstallationIdentityRepository(
      storage,
      randomBytes: (n) => List.filled(n, 1),
    );
    await expectLater(
      repo.getOrCreate(),
      throwsA(isA<IdentityStorageException>()),
    );
    expect(storage.writes, 0);
    storage.failRead = false;
    storage.failWrite = true;
    await expectLater(
      repo.getOrCreate(),
      throwsA(isA<IdentityStorageException>()),
    );
    expect(storage.value, isNull);
    storage.failWrite = false;
    expect((await repo.getOrCreate()).secret, hasLength(43));
  });

  test(
    'ambiguous committed write is recovered without replacing secret',
    () async {
      final storage = MemoryStorage()..commitThenFail = true;
      var count = 0;
      final repo = InstallationIdentityRepository(
        storage,
        randomBytes: (n) {
          count++;
          return List.filled(n, count);
        },
      );
      await expectLater(
        repo.getOrCreate(),
        throwsA(isA<IdentityStorageException>()),
      );
      final persisted = storage.value;
      storage.commitThenFail = false;
      await repo.getOrCreate();
      expect(storage.value, persisted);
      expect(count, 2);
      expect(storage.writes, 1);
    },
  );

  test(
    'corrupt records and invalid randomness never overwrite storage',
    () async {
      final storage = MemoryStorage()..value = '{bad';
      final repo = InstallationIdentityRepository(
        storage,
        randomBytes: (n) => [],
      );
      await expectLater(
        repo.getOrCreate(),
        throwsA(isA<IdentityStorageException>()),
      );
      expect(storage.value, '{bad');
      expect(storage.writes, 0);
      storage.value = null;
      await expectLater(
        repo.getOrCreate(),
        throwsA(isA<IdentityStorageException>()),
      );
      expect(storage.writes, 0);
    },
  );
}
