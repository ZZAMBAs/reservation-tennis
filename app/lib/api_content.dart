import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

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
      if (!mounted) return;
      setState(() {
        if (cursor != null && data != null) {
          result['slots'] = [
            ...data!['slots'] as List,
            ...result['slots'] as List,
          ];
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
          if ((current['openings'] as List).isEmpty)
            const ListTile(title: Text('확인된 일정이 없습니다.')),
          for (final o in current['openings'] as List)
            ListTile(
              title: Text(
                '${names[o['facilityId']] ?? o['facilityId']} · ${o['reservationType'] == 'resident' ? '거주자' : '일반'}',
              ),
              subtitle: Text(
                '${_time(o['opensAt'])}\n이용 기간 ${o['periodStart']} ~ ${o['periodEnd']}',
              ),
              trailing: _bookingLink(context, links[o['facilityId']]),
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
