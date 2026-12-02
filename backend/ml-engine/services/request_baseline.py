"""Verified register coverage is separate from live reservations and synthetic data."""
import pandas as pd
from database import get_db_connection

def load_request_baseline(facility=None):
    with get_db_connection('ml') as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.ml_request_history')")
            if cur.fetchone()[0] is None:return None
        coverage=pd.read_sql_query('SELECT * FROM public.ml_request_coverage ORDER BY coverage_end DESC LIMIT 1',conn)
        if coverage.empty:return None
        info=coverage.iloc[0]
        catalog=pd.read_sql_query('''SELECT DISTINCT a.asset_name FROM public.ml_request_facilities f
            JOIN public.asset_details a USING(asd_id) WHERE f.dataset_id=%s ORDER BY a.asset_name''',conn,params=(info.dataset_id,))
        names=catalog.asset_name.tolist()
        if facility and facility not in names:raise ValueError('Unknown facility.')
        query='''SELECT r.reservation_date, CASE WHEN r.category='Vehicle' THEN 'Vehicle' ELSE 'Room' END AS booking_type,
            r.submitted_at::date AS created_date, count(*) AS daily_demand, false AS synthetic
            FROM public.ml_request_history r WHERE r.dataset_id=%s'''
        params=[info.dataset_id]
        if facility:
            query+=''' AND r.category='Facility' AND EXISTS(SELECT 1 FROM public.ml_request_facilities f
                JOIN public.asset_details a USING(asd_id) WHERE f.dataset_id=r.dataset_id AND f.request_id=r.request_id AND a.asset_name=%s)'''
            params.append(facility)
        query+=' GROUP BY r.reservation_date,r.category,r.submitted_at ORDER BY r.reservation_date'
        frame=pd.read_sql_query(query,conn,params=tuple(params))
        frame.attrs.update(coverage_start=str(info.coverage_start),coverage_end=str(info.coverage_end),
                           facility=facility,facilities=names,baseline=True)
        return frame
