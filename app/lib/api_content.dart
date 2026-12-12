import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import 'account_session.dart';
import 'reservation_api.dart';

String _time(dynamic value) {
  if (value is! int) return '확인되지 않음';
  final d = DateTime.fromMillisecondsSinceEpoch(
    value,
    isUtc: true,
  ).add(const Duration(hours: 9));
  String two(int n) => n.toString().padLeft(2, '0');
  return '${d.year}-${two(d.month)}-${two(d.day)} ${two(d.hour)}:${two(d.minute)} (한국 시간)';
}

void _validateHome(Map<String, dynamic> result, String? cursor) {
  const invalid = ApiException('예약 정보를 확인할 수 없습니다. 다시 조회해 주세요.');
  bool text(dynamic value) => value is String && value.trim().isNotEmpty;
  bool instant(dynamic value) =>
      value is int && value >= 0 && value <= 8640000000000000;
  final facilities = result['facilities'];
  final states = result['facilityStates'];
  final openings = result['openings'];
  final slots = result['slots'];
  final next = result['nextCursor'];
  if (facilities is! List ||
      states is! List ||
      openings is! List ||
      slots is! List ||
      (next != null &&
          (next is! String ||
              !RegExp(r'^\d{1,15}:[a-f0-9]{64}$').hasMatch(next) ||
              next == cursor))) {
    throw invalid;
  }
  if (next is String && cursor != null) {
    final oldParts = cursor.split(':');
    final newParts = next.split(':');
    final oldTime = int.tryParse(oldParts.first);
    final newTime = int.tryParse(newParts.first);
    if (oldParts.length != 2 ||
        oldTime == null ||
        newTime == null ||
        newTime < oldTime ||
        (newTime == oldTime && newParts.last.compareTo(oldParts.last) <= 0)) {
      throw invalid;
    }
  }
  final ids = <String>{};
  for (final f in facilities) {
    if (f is! Map ||
        !text(f['id']) ||
        !text(f['name']) ||
        !ids.add(f['id'] as String)) {
      throw invalid;
    }
  }
  final checks = <String, dynamic>{};
  for (final s in states) {
    if (s is! Map ||
        !text(s['facilityId']) ||
        !ids.contains(s['facilityId']) ||
        checks.containsKey(s['facilityId']) ||
        !['current', 'delayed', 'open_only'].contains(s['status']) ||
        (s['checkedAt'] != null && !instant(s['checkedAt'])) ||
        (s['status'] == 'current' && !instant(s['checkedAt']))) {
      throw invalid;
    }
    checks[s['facilityId'] as String] = s;
  }
  for (final o in openings) {
    if (o is! Map ||
        !ids.contains(o['facilityId']) ||
        !instant(o['opensAt']) ||
        !text(o['periodStart']) ||
        !text(o['periodEnd'])) {
      throw invalid;
    }
  }
  for (final s in slots) {
    if (s is! Map ||
        !text(s['id']) ||
        !text(s['court']) ||
        !instant(s['startsAt']) ||
        !instant(s['endsAt']) ||
        !instant(s['observedAt']) ||
        s['startsAt'] >= s['endsAt'] ||
        s['available'] != true) {
      throw invalid;
    }
    final state = checks[s['facilityId']];
    if (state == null ||
        state['status'] != 'current' ||
        state['checkedAt'] != s['observedAt']) {
      throw invalid;
    }
  }
  if (next is String &&
      (slots.isEmpty ||
          '${slots.last['startsAt']}:${slots.last['id']}' != next)) {
    throw invalid;
  }
}

Uri? _bookingUri(dynamic raw) {
  final uri = raw is String ? Uri.tryParse(raw) : null;
  if (uri == null ||
      uri.scheme != 'https' ||
      uri.host.isEmpty ||
      uri.userInfo.isNotEmpty) {
    return null;
  }
  return uri;
}

Widget _bookingLink(BuildContext context, dynamic raw, [dynamic fallback]) {
  final uri = _bookingUri(raw) ?? _bookingUri(fallback);
  if (uri == null) return const SizedBox.shrink();
  return TextButton(
    key: ValueKey('booking:$uri'),
    onPressed: () async {
      try {
        if (await launchUrl(uri, mode: LaunchMode.externalApplication)) return;
      } catch (_) {
        // Show the same message for unavailable browsers and launch failures.
      }
      if (context.mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(const SnackBar(content: Text('예약 페이지를 열지 못했습니다.')));
      }
    },
    child: const Text('공식 예약 페이지'),
  );
}

class ApiContent extends StatelessWidget {
  const ApiContent({
    super.key,
    required this.session,
    required this.api,
    required this.home,
    this.onSaved,
  });
  final AccountSession? session;
  final ReservationApi? api;
  final bool home;
  final VoidCallback? onSaved;
  @override
  Widget build(BuildContext context) {
    if (session == null || api == null) {
      return const ListTile(title: Text('로그인 후 이용할 수 있습니다.'));
    }
    return StreamBuilder<AccountIdentity?>(
      stream: session!.identities,
      builder: (context, snapshot) {
        if (snapshot.hasError) {
          return const ListTile(title: Text('계정 상태를 확인하지 못했습니다.'));
        }
        if (snapshot.connectionState == ConnectionState.waiting) {
          return const Center(child: CircularProgressIndicator());
        }
        if (snapshot.data == null) {
          return const ListTile(title: Text('로그인 후 이용할 수 있습니다.'));
        }
        final identity = snapshot.data!;
        return ValueListenableBuilder<String?>(
          valueListenable: identity.rejected,
          builder: (context, rejected, _) {
            if (rejected != null) return ListTile(title: Text(rejected));
            final bound = api!.forAccount(identity);
            return home
                ? HomeData(key: ObjectKey(identity), api: bound)
                : PreferencesData(
                    key: ObjectKey(identity),
                    api: bound,
                    onSaved: onSaved,
                  );
          },
        );
      },
    );
  }
}

class HomeData extends StatefulWidget {
  const HomeData({super.key, required this.api});
  final ReservationApi api;
  @override
  State<HomeData> createState() => _HomeDataState();
}

class _HomeDataState extends State<HomeData> {
  Map<String, dynamic>? data;
  String? error;
  bool busy = true;
  @override
  void initState() {
    super.initState();
    unawaited(load());
  }

  Future<void> load([String? cursor]) async {
    setState(() {
      busy = true;
      error = null;
    });
    try {
      final result = await widget.api.home(cursor);
      _validateHome(result, cursor);
      if (!mounted) return;
      setState(() {
        if (cursor != null && data != null) {
          final currentChecks = {
            for (final state in result['facilityStates'] as List)
              if (state['status'] == 'current' && state['checkedAt'] is int)
                state['facilityId']: state['checkedAt'],
          };
          final previousChecks = {
            for (final state in data!['facilityStates'] as List)
              if (state['status'] == 'current' && state['checkedAt'] is int)
                state['facilityId']: state['checkedAt'],
          };
          if ((result['facilityStates'] as List).any(
            (state) =>
                state['status'] == 'current' &&
                (state['checkedAt'] is! int ||
                    previousChecks[state['facilityId']] != state['checkedAt']),
          )) {
            throw const ApiException('시설 정보가 변경되었습니다. 다시 조회해 주세요.');
          }
          final slots = <String, dynamic>{};
          for (final slot in [
            ...data!['slots'] as List,
            ...result['slots'] as List,
          ]) {
            if (!currentChecks.containsKey(slot['facilityId']) ||
                slot['observedAt'] != currentChecks[slot['facilityId']]) {
              continue;
            }
            final id = slot['id'];
            if (id is! String || id.trim().isEmpty) {
              throw const ApiException('예약 정보를 확인할 수 없습니다. 다시 조회해 주세요.');
            }
            slots[id] = slot;
          }
          result['slots'] = slots.values.toList();
        }
        data = result;
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          data = null;
          error = e is ApiException ? e.message : '정보를 불러오지 못했습니다.';
        });
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final current = data;
    final names = {
      for (final f in (current?['facilities'] as List? ?? []))
        f['id']: f['name'],
    };
    final links = {
      for (final f in (current?['facilities'] as List? ?? []))
        f['id']: f['reservationUrl'],
    };
    final openings = current?['openings'] as List? ?? [];
    final missingOpenings = (current?['facilities'] as List? ?? []).where(
      (f) =>
          f['supportMode'] == 'open_only' &&
          !openings.any((o) => o['facilityId'] == f['id']),
    );
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        const Text('다음 예약 오픈'),
        if (busy) const LinearProgressIndicator(),
        if (error != null)
          ListTile(
            title: Text(error!),
            trailing: TextButton(
              onPressed: busy ? null : () => load(),
              child: const Text('다시 시도'),
            ),
          ),
        if (current != null) ...[
          if (openings.isEmpty && missingOpenings.isEmpty)
            const ListTile(title: Text('확인된 일정이 없습니다.')),
          for (final o in openings)
            ListTile(
              title: Text(
                '${names[o['facilityId']] ?? o['facilityId']} · ${o['reservationType'] == 'resident' ? '거주자' : '일반'}',
              ),
              subtitle: Text(
                '${_time(o['opensAt'])}\n이용 기간 ${o['periodStart']} ~ ${o['periodEnd']}',
              ),
              trailing: _bookingLink(context, links[o['facilityId']]),
            ),
          for (final f in missingOpenings)
            ListTile(
              title: Text(f['name'] as String),
              subtitle: const Text('오픈 일정 미확인'),
              trailing: _bookingLink(context, f['reservationUrl']),
            ),
          const Text('예약 가능한 자리'),
          if ((current['slots'] as List).isEmpty)
            const ListTile(title: Text('표시할 예약 정보가 없습니다.')),
          for (final s in current['slots'] as List)
            ListTile(
              title: Text(
                '${names[s['facilityId']] ?? s['facilityId']} · ${s['court']}',
              ),
              subtitle: Text(
                '${_time(s['startsAt'])} ~ ${_time(s['endsAt'])}\n'
                '${s['reservationType'] == 'resident' ? '거주자' : '일반'} · '
                '가격: ${s['price'] == null ? '미확인' : '${s['price']}원'}\n'
                '이용 제한: ${s['restriction'] ?? '미확인'}\n'
                '관측 시각: ${_time(s['observedAt'])}',
              ),
              trailing: _bookingLink(
                context,
                s['reservationUrl'],
                links[s['facilityId']],
              ),
            ),
          if (current['nextCursor'] != null)
            TextButton(
              onPressed: busy
                  ? null
                  : () => load(current['nextCursor'] as String),
              child: const Text('더 보기'),
            ),
          for (final s in current['facilityStates'] as List)
            ListTile(
              title: Text(
                '${names[s['facilityId']] ?? s['facilityId']} · ${switch (s['status']) {
                  'current' => '정상',
                  'delayed' => '조회 지연',
                  _ => '오픈 일정만 제공',
                }}',
              ),
              subtitle: Text('마지막 확인: ${_time(s['checkedAt'])}'),
            ),
          TextButton(
            onPressed: busy ? null : () => load(),
            child: const Text('새로고침'),
          ),
        ],
      ],
    );
  }
}

class PreferencesData extends StatefulWidget {
  const PreferencesData({super.key, required this.api, this.onSaved});
  final ReservationApi api;
  final VoidCallback? onSaved;
  @override
  State<PreferencesData> createState() => _PreferencesDataState();
}

class _PreferencesDataState extends State<PreferencesData> {
  List facilities = [];
  Map<String, dynamic>? settings;
  String? error;
  String? message;
  bool busy = true;
  @override
  void initState() {
    super.initState();
    unawaited(load());
  }

  Future<void> load() async {
    setState(() {
      busy = true;
      error = null;
    });
    try {
      final results = await Future.wait([
        widget.api.facilities(),
        widget.api.preferences(),
      ]);
      if (mounted) {
        setState(() {
          facilities = results[0]['facilities'] as List;
          settings = results[1];
        });
      }
    } catch (e) {
      if (mounted) {
        setState(
          () => error = e is ApiException ? e.message : '설정을 불러오지 못했습니다.',
        );
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> save() async {
    setState(() {
      busy = true;
      error = null;
      message = null;
    });
    try {
      final result = await widget.api.save(settings!);
      if (mounted) {
        setState(() {
          settings = result;
          message = '설정을 저장했습니다.';
        });
        widget.onSaved?.call();
      }
    } catch (e) {
      if (mounted) {
        setState(
          () => error = e is ApiException ? e.message : '설정을 저장하지 못했습니다.',
        );
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final value = settings;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const ListTile(title: Text('관심 시설')),
        if (busy) const LinearProgressIndicator(),
        if (error != null)
          ListTile(
            title: Text(error!),
            trailing: value == null
                ? TextButton(
                    onPressed: busy ? null : load,
                    child: const Text('다시 시도'),
                  )
                : null,
          ),
        if (message != null) Text(message!),
        if (value != null) ...[
          for (final f in facilities) ...[
            ListTile(title: Text(f['name'] as String)),
            for (final type in f['reservationTypes'] as List)
              CheckboxListTile(
                title: Text(type == 'resident' ? '거주자' : '일반'),
                value: (value['selections'] as List).any(
                  (s) =>
                      s['facilityId'] == f['id'] &&
                      (s['types'] as List).contains(type),
                ),
                onChanged: busy
                    ? null
                    : (checked) => setState(() {
                        final selections = value['selections'] as List;
                        final index = selections.indexWhere(
                          (s) => s['facilityId'] == f['id'],
                        );
                        if (checked == true) {
                          if (index < 0) {
                            selections.add({
                              'facilityId': f['id'],
                              'types': [type],
                            });
                          } else {
                            (selections[index]['types'] as List).add(type);
                          }
                        } else if (index >= 0) {
                          (selections[index]['types'] as List).remove(type);
                          if ((selections[index]['types'] as List).isEmpty) {
                            selections.removeAt(index);
                            (value['rules'] as List).removeWhere(
                              (r) => r['facilityId'] == f['id'],
                            );
                          }
                        }
                        message = null;
                      }),
              ),
          ],
          const ListTile(title: Text('알림 설정')),
          SwitchListTile(
            title: const Text('예약 오픈 알림'),
            value: value['openAlerts'] as bool,
            onChanged: busy
                ? null
                : (v) => setState(() {
                    value['openAlerts'] = v;
                    message = null;
                  }),
          ),
          SwitchListTile(
            title: const Text('빈자리 알림'),
            value: value['vacancyAlerts'] as bool,
            onChanged: busy
                ? null
                : (v) => setState(() {
                    value['vacancyAlerts'] = v;
                    message = null;
                  }),
          ),
          if ((value['rules'] as List).isNotEmpty)
            const ListTile(
              subtitle: Text(
                '기존 요일·시간·날짜 조건을 유지합니다. 시설 선택을 해제하면 해당 조건도 삭제됩니다.',
              ),
            ),
          FilledButton(
            onPressed: busy ? null : save,
            child: const Text('설정 저장'),
          ),
        ],
      ],
    );
  }
}
