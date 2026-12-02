from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from services.bottleneck_service import calculate_office_dwell_times
from services.edc_service import calculate_edc
from services.peak_demand_service import calculate_peak_demand
from services.route_performance_service import (
    calculate_document_routing_efficiency, 
    calculate_vehicle_scheduling_performance,
    recommend_optimized_routing,
    recommend_vehicle_allocation
)
from services.system_health_service import get_system_health_metrics
from services.descriptive_insights_service import get_administrative_insights


app = FastAPI(title="BSU-Trace Analytics Engine")

# Configure CORS so your React UI and Flutter app can securely poll data
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"], 
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.get("/api/analytics/bottlenecks")
def get_bottlenecks(start: str | None = None, end: str | None = None):
    """Endpoint serving descriptive bottleneck analytics for heatmap rendering."""
    try:
        data = calculate_office_dwell_times(start, end)
        return data
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Analytical engine error: {str(e)}")


# Add this endpoint below your bottleneck route
@app.get("/api/analytics/edc")
def get_edc_forecasts(route: str | None = None):
    """Endpoint serving selected working-time EDC forecasts with a separate safety allowance."""
    try:
        ids = [int(x) for x in route.split(',') if x.strip()] if route else None
        data = calculate_edc(ids)
        return data
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"EDC engine error: {str(e)}")

@app.get("/api/analytics/peak-demand")
def get_peak_demand_forecast(facility: str | None = None):
    """Endpoint serving hybrid 30-calendar-day demand projections."""
    try:
        data = calculate_peak_demand(facility)
        return data
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Forecasting engine error: {str(e)}")
    
@app.get("/api/analytics/route-performance")
def get_route_performance(start: str | None = None, end: str | None = None):
    """Endpoint serving document routing and vehicle scheduling performance."""
    try:
        return {
            "document_routes": calculate_document_routing_efficiency(start, end),
            "vehicle_scheduling": calculate_vehicle_scheduling_performance(start, end)
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Routing analytics error: {str(e)}")

@app.get("/api/analytics/system-health")
def get_system_health():
    """Endpoint serving database connection status and data quality audit."""
    try:
        return get_system_health_metrics()
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Health monitoring error: {str(e)}")

@app.get("/api/analytics/administrative-insights")
def get_admin_insights(start: str | None = None, end: str | None = None):
    """Administrative traffic, document-frequency, and asset-use summaries."""
    try:
        return get_administrative_insights(start, end)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Administrative analytics error: {str(e)}")
    
@app.get("/api/analytics/decision-support/route-optimization")
def get_route_recommendation(route: str):
    """Provides decision-support routing recommendations based on current bottlenecks."""
    try:
        stops = [int(x) for x in route.split(',') if x.strip()]
        return recommend_optimized_routing(stops)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/api/analytics/decision-support/vehicle-allocation")
def get_vehicle_recommendation(date: str, passengers: int = 1):
    """Recommends optimal fleet resource allocation for a given date."""
    try:
        return recommend_vehicle_allocation(date, passengers)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

if __name__ == "__main__":
    import os
    import uvicorn
    port = int(os.environ.get("PORT", 8000))
    uvicorn.run("main:app", host="0.0.0.0", port=port)
